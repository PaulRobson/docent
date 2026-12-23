import { readOk, sendJson } from '$lib/api/client';
import { loadModels } from '$lib/features/settings/models.svelte';
import { checkSetup, setup } from '$lib/features/settings/setup.svelte';
import { shortDate } from '$lib/ui/format';
import { dismissGeneration, listGenerations, stopGeneration } from '$lib/features/preparing/generations';
import { isGenerating, isSliceReviewed } from '$lib/session/session.svelte';
import { deleteSaved, listSaved, normalize, updateRecord } from '$lib/storage/record';
import { ask } from '$lib/ui/confirm.svelte';
import { isUnread, type Generation, type NoteMessage, type PrRecord, type PrRef, type SavedPr } from '$lib/types';
import { beginRound, dropRound, roundView } from '$lib/storage/rounds';
import { dismissAgentReview } from '$lib/features/panel/reviewCalls';
import { coverage } from '$lib/features/rounds/coverage';
import { isAzure } from '$lib/azure/ref';
import { isLocal, localName, LOCAL_OWNER } from '$lib/local/ref';

// The start page's lists: saved reviews, and open PRs you're part of on
// GitHub, with where each stands. Created once per visit to the page; its
// polling stops when the page goes.

// Open PRs you're part of on GitHub - asked to review, reviewed, or wrote.
export interface InvolvedPr extends PrRef {
	title: string;
	author?: string;
	updatedAt: string;
	createdAt: string;
	isDraft: boolean;
	decision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
	reviews: { state: string; author?: string }[];
	mine: boolean;
	// Its review threads not yet resolved; unknown in what was cached before
	// they were counted.
	unresolved?: number;
}

// A review deleted in the last week, which can be put back.
export interface DeletedPr extends PrRef {
	title?: string;
	deletedAt: number;
}

// Where a saved PR stands on its host now.
interface PrStatus extends PrRef {
	head: string;
	createdAt: string;
	updatedAt?: string;
	author?: string;
	mine?: boolean;
	state: 'OPEN' | 'CLOSED' | 'MERGED';
	// Its latest hundred commits, oldest first.
	commits?: { sha: string; date: string; merge: boolean }[];
	unresolved?: number;
}

// A round on a row: where it stands, as a bauble that links to it, and
// what its card says on hover.
export interface RoundBauble {
	n: number;
	label: string;
	// What its card says it is, where that's more than the badge says.
	detail?: string;
	tone: Tone;
	// Begun but not prepared yet.
	draft: boolean;
	href: string;
	commits?: number;
	dates?: string;
	progress?: { done: number; total: number };
	findings?: number;
	// Answers to your questions you haven't read yet.
	unread?: number;
	// Findings the panel's editor hasn't checked yet.
	checking?: number;
	// Only the latest round can go, so no other round's link changes.
	deletable: boolean;
}

export interface RowView {
	rounds: RoundBauble[];
	// Commits pushed since the latest round, to review as the next.
	fresh: number;
	// For a PR not opened yet: where it stands on GitHub.
	note?: string;
}

// A row on the page: a saved review, or a PR you're part of that Docent
// hasn't opened yet.
export type Row = SavedPr & { unsaved?: boolean };

export type Sort = 'none' | 'repo' | 'author';

export type Tone = 'new' | 'working' | 'ready' | 'going' | 'done' | 'bad' | 'quiet';

export const keyOf = (ref: PrRef) => `${ref.owner}/${ref.repo}/${ref.number}`;

// The author group local reviews go in, as they have no author.
export const LOCAL_GROUP = 'Local branches';

// A local repo as `/api/local-repo` reads it.
interface LocalRepo {
	path: string;
	branches: string[];
	current: string | null;
	defaultBase: string | null;
}

// The "Review a local branch" form: the repo read from the path entered,
// once typing pauses, and the branch and base picked from its branches.
export class LocalBranchForm {
	path = $state('');
	repo = $state<LocalRepo | null>(null);
	branch = $state('');
	base = $state('');
	error = $state<string | null>(null);
	reading = $state(false);
	opening = $state(false);
	#read = '';
	#turn = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;

	typed() {
		clearTimeout(this.#timer);
		if (!this.path.trim()) this.error = null;
		this.#timer = setTimeout(() => this.read(), 500);
	}

	// Reads the repo at the path, unless it's the one already read; `again`
	// reads it anyway, for branches made or deleted since, keeping the
	// branch and base picked while they're still there. The last path asked
	// for wins.
	async read({ again = false } = {}) {
		clearTimeout(this.#timer);
		const path = this.path.trim();
		const same = path === this.#read;
		if (same && !again) return;
		this.#read = path;
		const turn = ++this.#turn;
		if (!same || !path) this.repo = null;
		this.error = null;
		this.reading = !!path && !this.repo;
		if (!path) return;
		try {
			const repo = await readOk<LocalRepo>(await sendJson('/api/local-repo', { path }));
			if (turn !== this.#turn) return;
			const kept = (picked: string, otherwise: string | null) => (this.repo && repo.branches.includes(picked) ? picked : (otherwise ?? repo.branches[0] ?? ''));
			this.branch = kept(this.branch, repo.current);
			this.base = kept(this.base, repo.defaultBase);
			this.repo = repo;
		} catch (err) {
			if (turn !== this.#turn) return;
			this.repo = null;
			this.error = (err as Error).message;
		} finally {
			if (turn === this.#turn) this.reading = false;
		}
	}

	// Opens the review of the branch against the base, giving the page to go to.
	async open(): Promise<string | null> {
		if (!this.repo || !this.branch || !this.base) return null;
		this.opening = true;
		this.error = null;
		try {
			const ref = await readOk<PrRef>(await sendJson('/api/local-reviews', { path: this.repo.path, branch: this.branch, base: this.base }));
			return `/pr/${ref.owner}/${ref.repo}/${ref.number}`;
		} catch (err) {
			this.error = (err as Error).message;
			return null;
		} finally {
			this.opening = false;
		}
	}
}

// The page as it was last time, shown straight away so the lists don't
// reshuffle as each fetch lands; fresh results then update it in place.
const CACHE_KEY = 'docent.landing';

interface Cached {
	saved?: SavedPr[];
	involved?: InvolvedPr[];
	statuses?: Record<string, PrStatus>;
	hidden?: string[];
	pinned?: string[];
	login?: string | null;
}

function readCache(): Cached {
	try {
		return JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}');
	} catch {
		return {};
	}
}

// A conversation's latest answer, all that telling whether it's unread needs.
function lastAnswer(messages: NoteMessage[] | undefined): NoteMessage[] | undefined {
	const answer = messages?.findLast((m) => m.role === 'assistant');
	return answer ? [{ ...answer, text: '' }] : undefined;
}

// Whether any part of a round has been prepared.
const begun = (r: Partial<PrRecord>) => !!(r.slices || r.summary || r.conversation || r.fileNotes);

// Only what the rows need is kept, not each review's slices and notes; of
// earlier rounds, only where each stands.
function trimmed(pr: SavedPr): SavedPr {
	const r = pr.record;
	return {
		owner: pr.owner,
		repo: pr.repo,
		number: pr.number,
		record: {
			...normalize({}),
			title: r.title,
			author: r.author,
			completedAt: r.completedAt,
			preparedHead: r.preparedHead,
			range: r.range,
			rounds: r.rounds?.map((round) => ({
				range: round.range,
				preparedHead: round.preparedHead,
				completedAt: round.completedAt,
				summary: round.summary ? { what: '', why: '' } : null,
				slices: round.slices?.map((sl) => ({ ...sl, title: '', summary: '' })) ?? null,
				reviewed: round.reviewed,
				review: round.review?.posted ? ({ posted: round.review.posted } as PrRecord['review']) : undefined
			})),
			lastOpenedAt: r.lastOpenedAt,
			summary: r.summary ? { what: '', why: '' } : null,
			slices: r.slices?.map((sl) => ({ ...sl, title: '', summary: '' })) ?? null,
			reviewed: r.reviewed,
			review: r.review?.posted ? ({ posted: r.review.posted } as PrRecord['review']) : undefined,
			agentReviewers: r.agentReviewers.map((a) => ({ id: a.id, lastRun: a.lastRun })),
			feedback: Object.fromEntries(
				Object.entries(r.feedback).map(([k, d]) => [
					k,
					d
						? {
								...d,
								items: d.items.map((i) => ({
									id: i.id,
									body: '',
									included: i.included,
									readAt: i.readAt,
									edited: i.edited,
									editFailed: i.editFailed,
									messages: lastAnswer(i.messages)
								}))
							}
						: d
				])
			),
			// Enough of each thread to tell whether its latest reply is unread.
			notes: r.notes.map((n) => ({ ...n, messages: lastAnswer(n.messages) ?? [] }))
		}
	};
}

function readPref<T>(key: string, parse: (raw: string | null) => T): T {
	try {
		return parse(localStorage.getItem(key));
	} catch {
		return parse(null);
	}
}

function writePref(key: string, value: string) {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Remembering it is a nicety.
	}
}

export class StartPage {
	#cached = readCache();
	saved = $state<SavedPr[] | null>(this.#cached.saved ?? null);
	generations = $state<(PrRef & { generation: Generation })[]>([]);
	// Agent reviews running, or finished and not yet collected by the PR.
	agentReviews = $state<(PrRef & { reviewer: string; status: string; findings: number })[]>([]);
	now = $state(Date.now());
	// Refreshed on load and every few minutes. They're always listed; ones not
	// opened in Docent yet read as New.
	involved = $state<InvolvedPr[]>(this.#cached.involved ?? []);
	// Old PRs that can't be closed can be hidden: they leave the lists above
	// for a section of their own. Kept in Docent's settings.
	hiddenKeys = $state<string[]>(this.#cached.hidden ?? []);
	// PRs pinned above the rest, whatever state they're in, until unpinned:
	// one being worked on, or shown. Kept in Docent's settings too.
	pinnedKeys = $state<string[]>(this.#cached.pinned ?? []);
	statuses = $state<Record<string, PrStatus>>(this.#cached.statuses ?? {});
	// What Docent needs before it can do anything: the GitHub CLI or the Azure
	// CLI signed in, and a model to use. Null until checked.
	readonly gh = $derived(setup.current?.gh ?? null);
	readonly signedIn = $derived(!!setup.current?.gh.login || !!setup.current?.az.user);
	// Where the available models come from: "Claude Code", "Codex", a provider.
	modelSources = $state<string[] | null>(null);
	// The reviewer's GitHub login, to tell their own PRs apart.
	login = $state<string | null>(this.#cached.login ?? null);
	// How the lists are grouped, and the groups folded away, kept in this browser.
	sort = $state<Sort>(readPref('docent.sort', (v) => (v === 'repo' || v === 'author' ? v : 'none')));
	collapsed = $state<string[]>(readPref('docent.collapsedGroups', (v) => JSON.parse(v ?? '[]')));

	#statusesAt = 0;

	readonly rows = $derived.by((): Row[] => {
		const list: Row[] = [...(this.saved ?? [])];
		for (const i of this.involved) {
			if (list.some((r) => keyOf(r) === keyOf(i))) continue;
			list.push({ owner: i.owner, repo: i.repo, number: i.number, record: { ...normalize({}), title: i.title, author: i.author }, unsaved: true });
		}
		return list;
	});
	readonly pinned = $derived(this.rows.filter((pr) => this.isPinned(pr)));
	// What you've asked Docent for lately, latest first, above the PRs GitHub
	// has waiting, however many and however old those are.
	readonly inProgress = $derived(this.rows.filter((pr) => this.isInProgress(pr)).sort((a, b) => (b.record.lastOpenedAt ?? 0) - (a.record.lastOpenedAt ?? 0)));
	readonly notDone = $derived(this.rows.filter((pr) => !this.isDone(pr) && !this.isHidden(pr) && !this.isPinned(pr) && !this.isInProgress(pr)));
	// PRs the reviewer wrote get a section of their own.
	readonly active = $derived(this.notDone.filter((pr) => !this.isMine(pr)));
	readonly mine = $derived(this.notDone.filter((pr) => this.isMine(pr)));
	readonly hiddenRows = $derived(this.rows.filter((pr) => this.isHidden(pr) && !this.isPinned(pr) && !this.isInProgress(pr)));
	readonly done = $derived((this.saved ?? []).filter((pr) => this.isDone(pr) && !this.isHidden(pr) && !this.isPinned(pr)));
	readonly checked = $derived(this.gh !== null && this.modelSources !== null);
	readonly ready = $derived(this.signedIn && !!this.modelSources?.length);
	// A local branch needs a model, not the GitHub CLI.
	readonly localWaiting = $derived(this.modelSources !== null && !this.modelSources.length);
	readonly local = new LocalBranchForm();
	readonly anyRunning = $derived(this.generations.some(({ generation }) => isGenerating(generation)) || this.agentReviews.some((r) => r.status === 'running'));

	constructor() {
		$effect(() => {
			const cache = {
				saved: this.saved?.map(trimmed),
				involved: this.involved,
				statuses: this.statuses,
				hidden: this.hiddenKeys,
				pinned: this.pinnedKeys,
				login: this.login
			};
			writePref(CACHE_KEY, JSON.stringify(cache));
		});
		$effect(() => {
			this.#loadInvolved();
			const every = setInterval(() => this.#loadInvolved(), 5 * 60_000);
			return () => clearInterval(every);
		});
		$effect(() => {
			fetch('/api/hidden-prs')
				.then((res) => readOk<{ hidden: string[] }>(res))
				.then((r) => (this.hiddenKeys = r.hidden))
				.catch(() => {});
			fetch('/api/pinned-prs')
				.then((res) => readOk<{ pinned: string[] }>(res))
				.then((r) => (this.pinnedKeys = r.pinned))
				.catch(() => {});
		});
		// What was last found shows at once, and is checked again now if it
		// says Docent isn't ready, as it locks starting a review.
		$effect(() => {
			this.recheck().then(() => {
				if (!this.ready) this.recheck(true);
			});
		});
		// Setting up happens elsewhere, in a terminal or an app's sign-in, so
		// coming back to the page checks again until it's done.
		$effect(() => {
			if (!this.checked || this.ready) return;
			const again = () => this.recheck(true);
			window.addEventListener('focus', again);
			return () => window.removeEventListener('focus', again);
		});
		$effect(() => {
			this.refresh();
		});
		$effect(() => {
			const every = setInterval(() => this.saved && this.#loadStatuses(this.saved, true), 5 * 60_000);
			return () => clearInterval(every);
		});
		// Kept current whether or not anything's running, so a review's day
		// in progress runs out, and times like "5 min ago" stay right.
		$effect(() => {
			const tick = setInterval(() => (this.now = Date.now()), 60_000);
			return () => clearInterval(tick);
		});
		$effect(() => {
			if (!this.anyRunning) return;
			const poll = setInterval(() => this.refresh(), 2000);
			return () => clearInterval(poll);
		});
	}

	// What's set up on this machine, as last found, or `fresh`, checked again now.
	async recheck(fresh = false) {
		const [, models] = await Promise.all([checkSetup(fresh).catch(() => {}), loadModels(fresh)]);
		if (setup.current) this.login = setup.current.gh.login ?? null;
		if (models) this.modelSources = [...new Set(models.options.map((o) => o.source))];
	}

	#loadInvolved() {
		fetch('/api/involved-prs')
			.then((res) => readOk<{ prs: InvolvedPr[] }>(res))
			.then((r) => (this.involved = r.prs))
			.catch(() => {});
	}

	// Checked on load and every few minutes. A partial answer, without one
	// host's, updates the ones it has and keeps the rest as last known.
	#loadStatuses(list: SavedPr[], force = false) {
		if (!list.length || (!force && Date.now() - this.#statusesAt < 5 * 60_000)) return;
		this.#statusesAt = Date.now();
		sendJson('/api/pr-statuses', { prs: list.map(({ owner, repo, number }) => ({ owner, repo, number })) })
			.then((res) => readOk<{ statuses: PrStatus[]; partial?: boolean }>(res))
			.then((r) => {
				const fresh = Object.fromEntries(r.statuses.map((st) => [keyOf(st), st]));
				this.statuses = r.partial ? { ...this.statuses, ...fresh } : fresh;
			})
			.catch(() => {});
	}

	// Reads saved reviews and the backend's runs together.
	async refresh() {
		const deleted = this.#loadDeleted();
		fetch('/api/agent-reviews')
			.then((res) => readOk<{ reviews: StartPage['agentReviews'] }>(res))
			.then(({ reviews }) => (this.agentReviews = reviews))
			.catch(() => {});
		const listed = await listGenerations().catch(() => []);
		// The backend saves what a run makes; a finished one is let go here.
		for (const { generation, ...ref } of listed) {
			if (generation.status === 'done') await dismissGeneration(ref);
		}
		const list = await listSaved().catch(() => [] as SavedPr[]);
		// A run can exist for a PR with nothing saved yet.
		for (const { generation: _, ...ref } of listed) {
			if (!list.some((s) => keyOf(s) === keyOf(ref))) list.push({ ...ref, record: normalize({}) });
		}
		this.saved = list.sort((a, b) => (b.record.lastOpenedAt ?? 0) - (a.record.lastOpenedAt ?? 0));
		this.#loadStatuses(list);
		this.generations = listed.filter(({ generation }) => generation.status !== 'done');
		await deleted;
	}

	involvedOf(pr: PrRef) {
		return this.involved.find((i) => keyOf(i) === keyOf(pr));
	}

	isMine(pr: SavedPr) {
		if (isLocal(pr.owner)) return false;
		if (isAzure(pr.owner)) return !!this.statuses[keyOf(pr)]?.mine;
		return !!this.involvedOf(pr)?.mine || (!!this.login && this.authorOf(pr) === this.login);
	}

	isHidden(pr: PrRef) {
		return this.hiddenKeys.includes(keyOf(pr));
	}

	async setHidden(pr: PrRef, hidden: boolean) {
		this.hiddenKeys = hidden ? [...this.hiddenKeys, keyOf(pr)] : this.hiddenKeys.filter((k) => k !== keyOf(pr));
		const res = await sendJson('/api/hidden-prs', { owner: pr.owner, repo: pr.repo, number: pr.number, hidden }, 'PUT').catch(() => null);
		if (res?.ok) this.hiddenKeys = (await res.json()).hidden;
	}

	// Reviews deleted in the last week, to put back; the one just deleted is
	// offered back at once.
	deleted = $state<DeletedPr[]>([]);
	justDeleted = $state<DeletedPr | null>(null);
	restoreError = $state<string | null>(null);

	#loadDeleted() {
		return fetch('/api/deleted-prs')
			.then((res) => readOk<{ deleted: DeletedPr[] }>(res))
			.then((r) => (this.deleted = r.deleted))
			.catch(() => {});
	}

	async restore(d: DeletedPr) {
		this.restoreError = null;
		try {
			await readOk(await sendJson('/api/deleted-prs', d));
			if (this.justDeleted && keyOf(this.justDeleted) === keyOf(d)) this.justDeleted = null;
		} catch (err) {
			this.restoreError = (err as Error).message;
		}
		await this.refresh();
	}

	// The PR whose GitHub threads are open to go through, over the list.
	threadsOpen = $state<Row | null>(null);
	openThreads(pr: Row) {
		this.threadsOpen = pr;
	}

	// How many of its GitHub threads are unresolved, if known.
	unresolvedOf(pr: PrRef): number | undefined {
		return this.statuses[keyOf(pr)]?.unresolved ?? this.involvedOf(pr)?.unresolved;
	}

	// Once threads have been resolved or reopened, so the row says so now.
	setUnresolved(pr: PrRef, n: number) {
		const key = keyOf(pr);
		if (this.unresolvedOf(pr) === n) return;
		if (this.statuses[key]) this.statuses = { ...this.statuses, [key]: { ...this.statuses[key], unresolved: n } };
		this.involved = this.involved.map((i) => (keyOf(i) === key ? { ...i, unresolved: n } : i));
	}

	isPinned(pr: PrRef) {
		return this.pinnedKeys.includes(keyOf(pr));
	}

	// Docent preparing or reviewing it now, or opened in the last day, so it
	// stays at hand once its run is done. Not done, and not pinned: those
	// have places of their own. A hidden one shows only while Docent works on it.
	isInProgress(pr: Row): boolean {
		if (pr.unsaved || this.isDone(pr) || this.isPinned(pr)) return false;
		const generation = this.generationFor(pr);
		if (generation?.status === 'queued' || isGenerating(generation)) return true;
		if (this.panelFor(pr)?.running || this.#checking(pr)) return true;
		if (this.isHidden(pr)) return false;
		return this.now - (pr.record.lastOpenedAt ?? 0) < 24 * 60 * 60_000;
	}

	async setPinned(pr: PrRef, pinned: boolean) {
		this.pinnedKeys = pinned ? [...this.pinnedKeys, keyOf(pr)] : this.pinnedKeys.filter((k) => k !== keyOf(pr));
		const res = await sendJson('/api/pinned-prs', { owner: pr.owner, repo: pr.repo, number: pr.number, pinned }, 'PUT').catch(() => null);
		if (res?.ok) this.pinnedKeys = (await res.json()).pinned;
	}

	setSort(value: Sort) {
		this.sort = value;
		writePref('docent.sort', value);
	}

	toggleGroup(key: string) {
		this.collapsed = this.collapsed.includes(key) ? this.collapsed.filter((k) => k !== key) : [...this.collapsed, key];
		writePref('docent.collapsedGroups', JSON.stringify(this.collapsed));
	}

	// A list in groups: one group by recency, else one per repo or author.
	// Oldest first throughout: the longest-waiting PRs are cleared first.
	grouped(list: Row[]) {
		list = [...list].sort((a, b) => this.raisedAt(a) - this.raisedAt(b));
		if (this.sort === 'none') return [{ label: '', items: list }];
		const labelOf = (pr: Row) =>
			this.sort === 'repo' ? `${pr.owner}/${pr.repo}` : isLocal(pr.owner) ? LOCAL_GROUP : (this.authorOf(pr) ?? 'Author not known yet');
		const byLabel = new Map<string, Row[]>();
		for (const pr of list) byLabel.set(labelOf(pr), [...(byLabel.get(labelOf(pr)) ?? []), pr]);
		return [...byLabel.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, items]) => ({ label, items }));
	}

	// Whether a group's label, as `grouped` gives it, holds local reviews.
	isLocalGroup(label: string) {
		return this.sort === 'repo' ? label.startsWith(`${LOCAL_OWNER}/`) : this.sort === 'author' && label === LOCAL_GROUP;
	}

	authorOf(pr: SavedPr) {
		if (isLocal(pr.owner)) return undefined;
		return pr.record.author ?? this.statuses[keyOf(pr)]?.author ?? this.involvedOf(pr)?.author;
	}

	raisedAt(pr: SavedPr) {
		return Date.parse(this.statuses[keyOf(pr)]?.createdAt ?? this.involvedOf(pr)?.createdAt ?? '') || 0;
	}

	reviewState(r: InvolvedPr): string {
		const draft = r.isDraft ? 'Draft · ' : '';
		if (r.decision === 'APPROVED') return `${draft}Approved`;
		if (r.decision === 'CHANGES_REQUESTED') return `${draft}Changes requested`;
		const by = [...new Set(r.reviews.map((v) => v.author).filter(Boolean))];
		if (!by.length) return `${draft}No reviews yet`;
		return `${draft}Reviewed by ${by[0]}${by.length > 1 ? ` +${by.length - 1}` : ''}`;
	}

	// Done, and not since given more to review: commits pushed to
	// a PR still open bring it back.
	isDone(pr: Row): boolean {
		return !!pr.record.completedAt && !this.rowOf(pr).fresh;
	}

	// A review's rounds, oldest first, each read like a record.
	roundsOf(pr: Row): PrRecord[] {
		return [...(pr.record.rounds ?? []).map((_, i) => roundView(pr.record, i)), pr.record];
	}

	// What a row shows: a bauble per round, each opening its round, and the
	// commits pushed since, to review as the next. A round begun but not
	// prepared is a draft. A done review, or a closed PR, counts no new
	// commits: it isn't asking for more.
	rowOf(pr: Row): RowView {
		const involved = this.involvedOf(pr);
		if (pr.unsaved) return { rounds: [], fresh: 0, note: involved ? this.reviewState(involved) : undefined };
		const rounds = this.roundsOf(pr);
		const generation = this.generationFor(pr);
		const status = this.statuses[keyOf(pr)];
		const ends = rounds.map((r, i) => {
			const latest = i === rounds.length - 1;
			return { range: r.range, end: begun(r) || (latest && generation) ? (r.preparedHead ?? (latest ? status?.head : undefined)) : undefined };
		});
		const covered = status?.commits ? coverage(status.commits, ends) : null;
		const base = `/pr/${pr.owner}/${pr.repo}/${pr.number}`;
		const day = (iso: string) => shortDate(iso);
		const baubles = rounds.map((r, i): RoundBauble => {
			const latest = i === rounds.length - 1;
			const state = this.#stateOfRound(pr, r, latest);
			const span = covered?.spans[i];
			const held = span && status?.commits ? status.commits.filter((c, k) => !c.merge && k > span.from && k <= span.to) : [];
			const slices = r.slices ?? (latest ? generation?.results.slices : undefined) ?? [];
			const findings = latest ? this.panelFor(pr)?.findings : undefined;
			// Earlier rounds aren't kept here in enough detail to tell.
			const unread = latest ? [...Object.values(r.feedback).flatMap((d) => d?.items ?? []), ...r.notes].filter(isUnread).length : 0;
			return {
				n: i + 1,
				label: state.label,
				...(state.detail ? { detail: state.detail } : {}),
				tone: state.tone,
				draft: rounds.length > 1 && latest && !begun(r) && !generation,
				href: rounds.length > 1 ? `${base}/round-${i + 1}` : base,
				...(held.length
					? {
							commits: held.length,
							dates: day(held[0].date) === day(held.at(-1)!.date) ? day(held[0].date) : `${day(held[0].date)} – ${day(held.at(-1)!.date)}`
						}
					: {}),
				...(slices.length ? { progress: { done: slices.filter((sl) => isSliceReviewed(sl, r.reviewed)).length, total: slices.length } } : {}),
				...(findings ? { findings } : {}),
				...(unread ? { unread } : {}),
				...(latest && this.#checking(pr) ? { checking: this.#checking(pr) } : {}),
				deletable: latest && rounds.length > 1
			};
		});
		const closed = !!status && status.state !== 'OPEN';
		// A closed PR isn't asking for more; an open one is, done or not.
		const fresh = closed || !rounds.some((r) => begun(r)) ? 0 : (covered?.fresh ?? 0);
		return { rounds: baubles, fresh };
	}

	// Begins the next round from the list, for its commits to be chosen.
	async startRound(pr: Row): Promise<string> {
		const n = this.roundsOf(pr).length + 1;
		await updateRecord(pr, (r) => beginRound(r, null));
		return `/pr/${pr.owner}/${pr.repo}/${pr.number}/round-${n}`;
	}

	// Takes back the latest round, its threads, findings and review with it.
	async deleteRound(pr: Row) {
		const rounds = this.roundsOf(pr);
		const n = rounds.length;
		if (n < 2) return;
		if (
			!(await ask({
				title: `Delete round ${n}?`,
				body: 'Its threads, findings and review go with it. The commits it covered can go into a new round.',
				action: 'Delete'
			}))
		)
			return;
		const generation = this.generationFor(pr);
		if (isGenerating(generation)) await stopGeneration(pr).catch(() => {});
		if (generation) await dismissGeneration(pr).catch(() => {});
		for (const { id } of pr.record.agentReviewers) await dismissAgentReview(pr, id, true);
		await updateRecord(pr, dropRound).catch(() => {});
		await this.refresh();
	}

	// Where a round stands, as one of a few states. Preparing and the panel
	// are the latest round's.
	// Purple is untouched, blue Docent working or ready for you, amber you
	// partway through, green done.
	#stateOfRound(pr: Row, r: PrRecord, latest: boolean): { label: string; detail?: string; tone: Tone } {
		if (pr.unsaved) return { label: 'New', tone: 'new' };
		const generation = latest ? this.generationFor(pr) : undefined;
		if (generation?.status === 'queued') return { label: 'Queued', tone: 'ready' };
		if (isGenerating(generation) && generation?.steps.summary.status !== 'done') return { label: 'Preparing', tone: 'working' };
		if (generation?.status === 'failed') return { label: 'Preparing failed', tone: 'bad' };
		if (generation?.status === 'stopped' && !r.summary) return { label: 'Stopped', tone: 'quiet' };
		if (r.completedAt) return { label: r.review?.posted ? (isLocal(pr.owner) ? 'Saved' : 'Posted') : 'Done', tone: 'done' };
		if (r.review?.posted?.pending) return { label: 'Pending on GitHub', tone: 'going' };
		// The editor checking what the reviewers found is part of reviewing.
		if (latest && (this.panelFor(pr)?.running || this.#checking(pr))) return { label: 'Reviewing', tone: 'working' };
		const slices = r.slices ?? generation?.results.slices ?? [];
		const done = slices.filter((s) => isSliceReviewed(s, r.reviewed)).length;
		if (slices.length && done === slices.length) return { label: 'Read', tone: 'going' };
		if (done > 0) return { label: 'In progress', tone: 'going' };
		if (r.summary || slices.length) return { label: 'Ready', tone: 'ready' };
		// Opened but never prepared is as untouched as never opened.
		return { label: 'New', detail: 'Not prepared', tone: 'new' };
	}

	// Findings not yet through the panel's editor. The backend saves them
	// into the review as they come, so they're all in the record.
	#checking(pr: SavedPr): number {
		return Object.entries(pr.record.feedback)
			.filter(([key]) => key.startsWith('agent-'))
			.reduce((n, [, d]) => n + (d?.items.filter((i) => !i.edited && !i.editFailed).length ?? 0), 0);
	}

	// Where a PR's panel is: reviewing, or done with its findings in.
	panelFor(pr: SavedPr): { running: number; findings: number } | null {
		const live = this.agentReviews.filter((r) => keyOf(r) === keyOf(pr));
		const running = live.filter((r) => r.status === 'running').length;
		const ran = live.length > 0 || pr.record.agentReviewers.some((a) => a.lastRun);
		if (!ran) return null;
		// Saved into the review as they come, so the record has them all.
		const findings = Object.entries(pr.record.feedback)
			.filter(([key]) => key.startsWith('agent-'))
			.reduce((n, [, d]) => n + (d?.items.length ?? 0), 0);
		return { running, findings };
	}

	generationFor(pr: SavedPr): Generation | undefined {
		return this.generations.find((g) => keyOf(g) === keyOf(pr))?.generation;
	}

	async remove(pr: SavedPr) {
		const title = pr.record.title ?? (isLocal(pr.owner) ? localName(pr.repo) : `#${pr.number}`);
		if (!(await ask({ title: `Delete your review of “${title}”?`, body: 'Its threads and feedback go with it.', action: 'Delete' }))) return;
		const generation = this.generationFor(pr);
		if (isGenerating(generation)) await stopGeneration(pr).catch(() => {});
		await dismissGeneration(pr);
		await deleteSaved(pr);
		await this.refresh();
		this.justDeleted = this.deleted.find((d) => keyOf(d) === keyOf(pr)) ?? null;
	}
}
