import type { Pull } from '../github/gh.server.js';
import type { GitHubComments, GitHubThread } from '../github/comments.server.js';
import type { ConversationEntry, InlineThread, PrConversation, PrStatus, ReviewEntry } from '../github/github.server.js';
import type { ReviewEvent, ReviewPayload } from '../features/posting/postReview.server.js';
import { persistent } from '../storage/persistent.server.js';
import { database } from '../storage/store.server.js';
import type { AutoMerge, PrCommit, PrRef } from '../types.js';
import { AzureError, azureGit, azureList, azureOrg, azureText, azureToken, confirmAccount } from './client.server.js';
import { azurePrUrl, azureRepo } from './ref.js';

// An Azure DevOps PR, read and written in the shapes GitHub's are.

interface Identity {
	id: string;
	displayName: string;
}

interface RawPull {
	title: string;
	description?: string;
	status: 'active' | 'abandoned' | 'completed';
	creationDate: string;
	closedDate?: string;
	forkSource?: object;
	createdBy: Identity;
	lastMergeSourceCommit?: { commitId: string };
	lastMergeTargetCommit?: { commitId: string };
	autoCompleteSetBy?: Identity;
	completionOptions?: { mergeStrategy?: 'noFastForward' | 'squash' | 'rebase' | 'rebaseMerge'; squashMerge?: boolean };
	reviewers?: (Identity & { vote: number; isContainer?: boolean })[];
}

interface Iteration {
	id: number;
	createdDate: string;
	sourceRefCommit: { commitId: string };
	targetRefCommit: { commitId: string };
}

interface Position {
	line: number;
	offset: number;
}

interface Places {
	leftFileStart?: Position | null;
	leftFileEnd?: Position | null;
	rightFileStart?: Position | null;
	rightFileEnd?: Position | null;
}

export interface RawThread {
	id: number;
	status?: string;
	isDeleted?: boolean;
	publishedDate: string;
	lastUpdatedDate: string;
	comments: { id: number; author: Identity; content?: string; publishedDate: string; commentType: string; isDeleted?: boolean }[];
	threadContext?: (Places & { filePath: string }) | null;
	pullRequestThreadContext?: {
		iterationContext?: { firstComparingIteration: number; secondComparingIteration: number };
		trackingCriteria?: {
			firstComparingIteration: number;
			secondComparingIteration: number;
			origLeftFileStart?: Position;
			origLeftFileEnd?: Position;
			origRightFileStart?: Position;
			origRightFileEnd?: Position;
		};
	} | null;
	properties?: Record<string, { $value: unknown }>;
	identities?: Record<string, Identity> | null;
}

const rawPull = ({ owner, repo, number }: PrRef) => azureGit<RawPull>(owner, repo, `pullRequests/${number}`);

const iterationsOf = async ({ owner, repo, number }: PrRef) => (await azureGit<{ value: Iteration[] }>(owner, repo, `pullRequests/${number}/iterations`)).value;

// The commits the PR starts and ends at come from its latest iteration: the
// PR's own fields follow a push only once its merge has been tried again.
async function pullAt(ref: PrRef): Promise<{ raw: RawPull; iterations: Iteration[]; head: string; base: string }> {
	const [raw, iterations] = await Promise.all([rawPull(ref), iterationsOf(ref)]);
	const last = iterations.at(-1);
	const head = last?.sourceRefCommit.commitId ?? raw.lastMergeSourceCommit?.commitId;
	const base = last?.targetRefCommit.commitId ?? raw.lastMergeTargetCommit?.commitId;
	if (!head || !base) throw new Error('Azure DevOps has no commits for this PR.');
	return { raw, iterations, head, base };
}

function autoMergeOf({ autoCompleteSetBy, completionOptions }: RawPull): AutoMerge | null {
	if (!autoCompleteSetBy) return null;
	const { mergeStrategy, squashMerge } = completionOptions ?? {};
	const method = mergeStrategy === 'squash' || (!mergeStrategy && squashMerge) ? 'squash' : mergeStrategy?.startsWith('rebase') ? 'rebase' : 'merge';
	return { by: autoCompleteSetBy.displayName, method };
}

export async function azurePull(ref: PrRef): Promise<Pull> {
	const { raw, head, base } = await pullAt(ref);
	if (raw.forkSource) throw new Error("Docent doesn't support Azure DevOps PRs from forks.");
	return {
		title: raw.title,
		body: raw.description ?? null,
		htmlUrl: azurePrUrl(ref),
		author: raw.createdBy.displayName,
		head,
		base,
		autoMerge: autoMergeOf(raw)
	};
}

export async function azureMergeBase(owner: string, repo: string, base: string, head: string): Promise<string> {
	const { value } = await azureGit<{ value: { commitId: string }[] }>(owner, repo, `commits/${base}/mergebases`, { query: { otherCommitId: head } });
	if (!value.length) throw new Error(`${head.slice(0, 7)} and ${base.slice(0, 7)} have no commit in common.`);
	return value[0].commitId;
}

// Commits' parents, which a PR's list of commits leaves out. Kept by
// id alone, as a commit's id covers its parents in every repo.
const db = persistent('azure-tables', () => {
	const opened = database();
	opened.exec(`
    CREATE TABLE IF NOT EXISTS azure_parents (
      commit_sha TEXT PRIMARY KEY,
      parents TEXT NOT NULL
    )
  `);
	return opened;
});

async function parentsOf(owner: string, repo: string, sha: string): Promise<string[]> {
	const known = db.prepare('SELECT parents FROM azure_parents WHERE commit_sha = ?').get(sha) as { parents: string } | undefined;
	if (known) return JSON.parse(known.parents) as string[];
	const { parents } = await azureGit<{ parents: string[] }>(owner, repo, `commits/${sha}`);
	db.prepare('INSERT OR REPLACE INTO azure_parents (commit_sha, parents) VALUES (?, ?)').run(sha, JSON.stringify(parents));
	return parents;
}

// The PR's commits, oldest first, or only its latest `limit`.
export async function azureCommits({ owner, repo, number }: PrRef, limit = Infinity): Promise<PrCommit[]> {
	const listed = await azureList<{ commitId: string; author: { date: string }; comment: string }>(owner, repo, `pullRequests/${number}/commits`, { $top: 100 });
	const wanted = listed.slice(0, limit).reverse();
	const commits: PrCommit[] = [];
	for (let i = 0; i < wanted.length; i += 10) {
		commits.push(
			...(await Promise.all(
				wanted.slice(i, i + 10).map(async ({ commitId, author, comment }) => {
					const from = await parentsOf(owner, repo, commitId);
					return { sha: commitId, parent: from[0], date: author.date, message: comment.split('\n')[0], merge: from.length > 1 };
				})
			))
		);
	}
	return commits;
}

export async function azureFileAt(owner: string, repo: string, sha: string, path: string): Promise<string | null> {
	const query = { path: `/${path}`, 'versionDescriptor.version': sha, 'versionDescriptor.versionType': 'commit', $format: 'octetStream' };
	return azureText(owner, repo, 'items', query).catch(() => null);
}

// Who's signed in to each organization, kept with the token it was asked
// with, as a new token can be another account's.
const viewers = persistent('azure.viewers', () => new Map<string, { token: string; who: Promise<Identity> }>());

export async function azureViewer(owner: string, repo: string): Promise<Identity> {
	const { org } = azureRepo(owner, repo);
	const token = await azureToken();
	const known = viewers.get(org);
	if (known?.token === token) return known.who;
	const who = azureOrg<{ authenticatedUser: { id: string; customDisplayName?: string; providerDisplayName: string } }>(org, '_apis/connectionData', {
		query: { 'api-version': '7.1-preview' }
	}).then(({ authenticatedUser: me }) => ({ id: me.id, displayName: me.customDisplayName ?? me.providerDisplayName }));
	viewers.set(org, { token, who });
	who.catch(() => {
		if (viewers.get(org)?.who === who) viewers.delete(org);
	});
	return who;
}

const RESOLVED = ['fixed', 'wontFix', 'closed', 'byDesign'];
const isResolved = (t: RawThread) => RESOLVED.includes(t.status ?? '');

// What people said in a thread. Azure DevOps logs pushes, votes and policies
// as threads too, with only system comments in them.
const saidIn = (t: RawThread) => (t.isDeleted ? [] : t.comments.filter((c) => !c.isDeleted && c.commentType !== 'system' && c.content));

// The PR's threads, those on lines placed where the lines are at `iteration`
// against the base when it's given.
async function threadsOf({ owner, repo, number }: PrRef, iteration?: number): Promise<RawThread[]> {
	const query: Record<string, number> = iteration ? { $iteration: iteration, $baseIteration: 0 } : {};
	return (await azureGit<{ value: RawThread[] }>(owner, repo, `pullRequests/${number}/threads`, { query })).value;
}

const STATES: Record<number, string> = { 10: 'APPROVED', 5: 'APPROVED', [-5]: 'CHANGES_REQUESTED', [-10]: 'CHANGES_REQUESTED' };

// Azure DevOps has votes and threads where GitHub has reviews, so all one
// person said counts as their review, by their id.
const reviewOf = (author: Identity) => `r${author.id}`;

// Who a vote's thread is about. Azure DevOps names them in one of two
// properties, or only as the author of its comment.
function voterOf({ properties, identities, comments }: RawThread): string | undefined {
	const named = identities?.[String(properties?.CodeReviewVotedByIdentity?.$value)]?.id ?? properties?.CodeReviewVotedByTfId?.$value;
	return (named as string | undefined) ?? comments[0]?.author.id;
}

const plainId = (id: string) => id.replaceAll('-', '').toLowerCase();

// Each person who voted or started a thread, with their vote and when they
// last did either.
export function azureReviews(raw: Pick<RawPull, 'reviewers' | 'creationDate'>, threads: RawThread[]): GitHubComments['reviews'] {
	const people = new Map<string, GitHubComments['reviews'][number]>();
	const seen = (author: Identity, at: string) => {
		const review = people.get(author.id) ?? { id: reviewOf(author), author: author.displayName, state: 'COMMENTED', createdAt: at, comments: 0 };
		if (at > review.createdAt) review.createdAt = at;
		people.set(author.id, review);
		return review;
	};
	const voted = new Map<string, string>();
	for (const t of threads) {
		const [first] = saidIn(t);
		const voter = t.properties?.CodeReviewThreadType?.$value === 'VoteUpdate' ? voterOf(t) : undefined;
		if (first) seen(first.author, first.publishedDate);
		else if (voter) voted.set(plainId(voter), t.publishedDate);
	}
	for (const r of raw.reviewers ?? []) if (STATES[r.vote] && !r.isContainer) seen(r, voted.get(plainId(r.id)) ?? raw.creationDate).state = STATES[r.vote];
	for (const c of threads.filter((t) => t.threadContext).flatMap(saidIn)) {
		const review = people.get(c.author.id);
		if (review) review.comments++;
	}
	return [...people.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const entryOf = (c: RawThread['comments'][number]) => ({ author: c.author.displayName, body: c.content!, createdAt: c.publishedDate });

// A thread on a file, placed at the latest iteration. One left on an earlier
// iteration is outdated unless its lines were tracked to the latest one.
export function azureThread(t: RawThread, iterations: Pick<Iteration, 'id' | 'sourceRefCommit'>[]): GitHubThread {
	const at = t.threadContext!;
	const { iterationContext: left, trackingCriteria: from } = t.pullRequestThreadContext ?? {};
	const side = at.rightFileStart ? ('new' as const) : ('old' as const);
	const start = at.rightFileStart ?? at.leftFileStart;
	const end = at.rightFileEnd ?? at.leftFileEnd ?? start;
	const latest = iterations.at(-1)?.id;
	const tracked = !!from && from.secondComparingIteration === latest;
	const leftOnLatest =
		!left || (left.secondComparingIteration === latest && (side === 'new' || left.firstComparingIteration === left.secondComparingIteration));
	const placed = !!start && (tracked || leftOnLatest);
	const originalStart = from?.origRightFileStart ?? from?.origLeftFileStart ?? start;
	const originalEnd = from?.origRightFileEnd ?? from?.origLeftFileEnd ?? end;
	const commit = iterations.find((i) => i.id === left?.secondComparingIteration)?.sourceRefCommit.commitId;
	const said = saidIn(t);
	return {
		id: `t${t.id}`,
		fromReview: reviewOf(said[0].author),
		path: at.filePath.replace(/^\//, ''),
		outdated: !placed && !!(start ?? originalStart),
		...(originalEnd ? { originalLine: originalEnd.line } : {}),
		...(originalStart ? { originalStartLine: originalStart.line } : {}),
		...(commit ? { commit } : {}),
		...(placed ? { start: { side, line: start.line }, end: { side, line: end!.line } } : {}),
		entries: said.map(entryOf),
		node: String(t.id),
		resolved: isResolved(t)
	};
}

export async function azureComments(ref: PrRef): Promise<GitHubComments> {
	const [raw, iterations] = await Promise.all([rawPull(ref), iterationsOf(ref)]);
	const all = await threadsOf(ref, iterations.at(-1)?.id);
	const said = all.filter((t) => saidIn(t).length);
	return {
		threads: said.filter((t) => t.threadContext).map((t) => azureThread(t, iterations)),
		general: said
			.filter((t) => !t.threadContext)
			.flatMap((t) => saidIn(t).map((c) => ({ id: `c${t.id}-${c.id}`, ...entryOf(c) })))
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
		reviews: azureReviews(raw, all)
	};
}

export async function azureConversation(ref: PrRef): Promise<PrConversation> {
	const [raw, all] = await Promise.all([rawPull(ref), threadsOf(ref)]);
	const said = all.filter((t) => saidIn(t).length);
	const entries = (t: RawThread): ConversationEntry[] => saidIn(t).map((c) => ({ ...entryOf(c), review: reviewOf(c.author) }));
	return {
		prAuthor: raw.createdBy.displayName,
		reviews: azureReviews(raw, all)
			.filter((r) => r.state !== 'COMMENTED')
			.map(({ id, author, state, createdAt }): ReviewEntry => ({ id, author, state, createdAt, body: '' })),
		comments: said.filter((t) => !t.threadContext).flatMap(entries),
		threads: said.filter((t) => t.threadContext).map((t): InlineThread => ({ path: t.threadContext!.filePath.replace(/^\//, ''), entries: entries(t) }))
	};
}

const PR_STATES = { active: 'OPEN', completed: 'MERGED', abandoned: 'CLOSED' } as const;

// Where the PR stands now, or null when there's no such PR.
export async function azureStatus(ref: PrRef): Promise<PrStatus | null> {
	try {
		const [{ raw, iterations, head }, commits, threads, me] = await Promise.all([
			pullAt(ref),
			azureCommits(ref, 100),
			threadsOf(ref),
			azureViewer(ref.owner, ref.repo)
		]);
		const times = [raw.creationDate, raw.closedDate, iterations.at(-1)?.createdDate, ...threads.map((t) => t.lastUpdatedDate)].filter((t) => t !== undefined);
		return {
			...ref,
			head,
			createdAt: raw.creationDate,
			updatedAt: times.sort().at(-1)!,
			author: raw.createdBy.displayName,
			mine: raw.createdBy.id === me.id,
			state: PR_STATES[raw.status],
			unresolved: threads.filter((t) => t.threadContext && saidIn(t).length && !isResolved(t)).length,
			commits: commits.map(({ sha, date, merge }) => ({ sha, date, merge }))
		};
	} catch (err) {
		if (err instanceof AzureError && err.status === 404) return null;
		throw err;
	}
}

// Replies to, resolves or reopens a thread.
export async function changeAzureThread({ owner, repo, number }: PrRef, thread: string, change: { resolved?: boolean; reply?: string }): Promise<void> {
	await confirmAccount();
	const path = `pullRequests/${number}/threads/${encodeURIComponent(thread)}`;
	if (change.reply)
		await azureGit(owner, repo, `${path}/comments`, { method: 'POST', body: { content: change.reply, parentCommentId: 1, commentType: 'text' } });
	if (change.resolved !== undefined) await azureGit(owner, repo, path, { method: 'PATCH', body: { status: change.resolved ? 'fixed' : 'active' } });
}

// Azure DevOps' name for each outcome. A comment leaves the vote as it is.
const VOTES: Partial<Record<ReviewEvent, number>> = { APPROVE: 10, REQUEST_CHANGES: -5 };

// Azure DevOps keeps a line's whole width as an offset past its end.
const LINE_END = 2147483647;

const MARKDOWN = { 'Microsoft.TeamFoundation.Discussion.SupportsMarkdown': { $type: 'System.Int32', $value: 1 } };

// A comment on lines as a thread. Azure DevOps places one on a single side
// of the diff, so a selection across both sits on its last line.
export function threadToPost(comment: ReviewPayload['comments'][number], iteration: number, changeTrackingId: number | undefined): object {
	const sameSide = !comment.start_side || comment.start_side === comment.side;
	const start = { line: sameSide ? (comment.start_line ?? comment.line) : comment.line, offset: 1 };
	const end = { line: comment.line, offset: LINE_END };
	return {
		comments: [{ parentCommentId: 0, content: comment.body, commentType: 'text' }],
		status: 'active',
		properties: MARKDOWN,
		threadContext: {
			filePath: `/${comment.path}`,
			...(comment.side === 'LEFT' ? { leftFileStart: start, leftFileEnd: end } : { rightFileStart: start, rightFileEnd: end })
		},
		pullRequestThreadContext: {
			...(changeTrackingId === undefined ? {} : { changeTrackingId }),
			// The same iteration twice is that iteration against the base.
			iterationContext: { firstComparingIteration: iteration, secondComparingIteration: iteration }
		}
	};
}

// Each changed file's id in an iteration, which a thread on it needs to be
// followed across pushes.
async function trackingIds({ owner, repo, number }: PrRef, iteration: number): Promise<Map<string, number>> {
	const ids = new Map<string, number>();
	let skip = 0;
	do {
		const page = await azureGit<{
			changeEntries: { changeTrackingId: number; item?: { path?: string }; originalPath?: string }[];
			nextSkip?: number;
		}>(owner, repo, `pullRequests/${number}/iterations/${iteration}/changes`, { query: { $top: 2000, $skip: skip } });
		for (const c of page.changeEntries) ids.set(c.item?.path ?? c.originalPath ?? '', c.changeTrackingId);
		skip = page.nextSkip ?? 0;
	} while (skip);
	return ids;
}

// Reviews posted in full, for telling a page that lost Docent's answer
// whether its review went through.
const posted = persistent('azure.posted', () => new Map<string, number>());

const keyOf = ({ owner, repo, number }: PrRef) => `${owner}/${repo}/${number}`;

export const azurePostedSince = (ref: PrRef, since: number): string | null => ((posted.get(keyOf(ref)) ?? -Infinity) >= since ? azurePrUrl(ref) : null);

// One try at posting a review. Its threads carry its id, so they can be found
// on the PR when Azure DevOps' answer to posting them is lost.
interface Attempt {
	id: string;
	sent: string;
	resumed: boolean;
	// Its vote was sent and the answer lost, so it may still arrive.
	voteOpen: boolean;
}

interface Made {
	index: number;
	id: number;
}

// Each PR's attempt whose outcome isn't known, which posting the same review
// again resumes.
const unfinished = persistent('azure.unfinished', () => new Map<string, Attempt>());

// Takes the PR's unfinished attempt when it sent the same review, else starts
// one. It's removed when taken, so two posts at once never share one.
function takeAttempt(ref: PrRef, sent: string): Attempt {
	const kept = unfinished.get(keyOf(ref));
	unfinished.delete(keyOf(ref));
	return kept?.sent === sent ? kept : { id: crypto.randomUUID(), sent, resumed: false, voteOpen: false };
}

const POST_MARK = 'Docent.Post';

async function threadsMade(ref: PrRef, { id }: Attempt): Promise<Made[]> {
	return (await threadsOf(ref)).flatMap((t) => {
		const [attempt, index] = String(t.properties?.[POST_MARK]?.$value).split(':');
		return attempt === id && !t.isDeleted && t.comments[0] && !t.comments[0].isDeleted ? [{ index: Number(index), id: t.id }] : [];
	});
}

// Whether Azure DevOps turned a request down for good. After any other error,
// it may still have done what it was asked, or would if asked again.
const isRefusal = (err: unknown): err is AzureError => err instanceof AzureError && err.status < 500 && err.status !== 408 && err.status !== 429;

const LOOK_AFTER = [500, 1500, 2500];

// Sends a write. When its answer is lost, looks for what it did on the PR,
// and fails only if that isn't there.
async function writeOrFind<T>(write: () => Promise<T>, find: () => Promise<T | undefined>): Promise<T> {
	try {
		return await write();
	} catch (err) {
		if (isRefusal(err)) throw err;
		for (const wait of LOOK_AFTER) {
			await new Promise((resolve) => setTimeout(resolve, wait));
			const found = await find().catch(() => undefined);
			if (found !== undefined) return found;
		}
		throw err;
	}
}

function postThread(ref: PrRef, attempt: Attempt, index: number, thread: object): Promise<Made> {
	const body = { ...thread, properties: { ...MARKDOWN, [POST_MARK]: { $type: 'System.String', $value: `${attempt.id}:${index}` } } };
	return writeOrFind(
		async () => ({ index, id: (await azureGit<{ id: number }>(ref.owner, ref.repo, `pullRequests/${ref.number}/threads`, { method: 'POST', body })).id }),
		async () => (await threadsMade(ref, attempt)).find((m) => m.index === index)
	);
}

const hasVote = async (ref: PrRef, me: Identity, vote: number) =>
	!!(await rawPull(ref)).reviewers?.some((r) => plainId(r.id) === plainId(me.id) && r.vote === vote);

// Whether a vote sent earlier is there. Failing to read it isn't a refusal of
// the review, whatever the error.
const voteArrived = (ref: PrRef, me: Identity, vote: number) =>
	hasVote(ref, me, vote).catch((cause) => {
		throw new Error("Couldn't read the vote.", { cause });
	});

async function castVote(ref: PrRef, me: Identity, vote: number): Promise<void> {
	await writeOrFind(
		async () => {
			await azureGit(ref.owner, ref.repo, `pullRequests/${ref.number}/reviewers/${me.id}`, { method: 'PUT', body: { id: me.id, vote } });
			return true;
		},
		async () => (await hasVote(ref, me, vote)) || undefined
	);
}

// Deletes what a refused attempt posted, and gives how many threads it
// couldn't delete. A resumed one's threads are read again, as an earlier post
// may arrive late.
async function undo(ref: PrRef, attempt: Attempt, made: Made[]): Promise<number> {
	const late = attempt.resumed ? await threadsMade(ref, attempt).catch(() => []) : [];
	const ids = new Set([...made, ...late].map((m) => m.id));
	const undone = await Promise.allSettled(
		[...ids].map((id) => azureGit(ref.owner, ref.repo, `pullRequests/${ref.number}/threads/${id}/comments/1`, { method: 'DELETE' }))
	);
	return undone.filter((r) => r.status === 'rejected').length;
}

const CARRY_ON = 'Posting it again from Docent carries on where this left off.';

// Posts a review as a thread per comment, one for its body, and a vote, which
// goes last as it can complete the PR. If one is refused, those before it are
// deleted. If an answer is lost they stay, and once that's the vote's they
// always do, as a vote that arrives late must keep its comments.
export async function postAzureReview(ref: PrRef, payload: ReviewPayload): Promise<{ url: string }> {
	await confirmAccount();
	const [iterations, me] = await Promise.all([iterationsOf(ref), azureViewer(ref.owner, ref.repo)]);
	const iteration = iterations.at(-1)?.id ?? 1;
	const tracking = payload.comments.length ? await trackingIds(ref, iteration) : new Map<string, number>();
	const threads = payload.comments.map((c) => threadToPost(c, iteration, tracking.get(`/${c.path}`)));
	if (payload.body) threads.push({ comments: [{ parentCommentId: 0, content: payload.body, commentType: 'text' }], status: 'active' });
	const vote = payload.event && VOTES[payload.event];

	const attempt = takeAttempt(ref, JSON.stringify([me.id, payload]));
	const keep = () => unfinished.set(keyOf(ref), { ...attempt, resumed: true });
	const done = () => {
		posted.set(keyOf(ref), Date.now());
		return { url: azurePrUrl(ref) };
	};
	const made = attempt.resumed
		? await threadsMade(ref, attempt).catch((err) => {
				keep();
				throw err;
			})
		: [];
	const missing = () => threads.flatMap((_, index) => (made.some((m) => m.index === index) ? [] : [index]));
	try {
		for (const index of missing()) made.push(await postThread(ref, attempt, index, threads[index]));
		if (vote && !(attempt.voteOpen && (await voteArrived(ref, me, vote)))) await castVote(ref, me, vote);
	} catch (err) {
		if (isRefusal(err)) {
			if (!attempt.voteOpen) {
				const stuck = await undo(ref, attempt, made);
				if (!stuck) throw err;
				keep();
				throw new Error(`${err.message} ${stuck} of its comments had already been posted and couldn't be deleted again. ${CARRY_ON}`);
			}
			if (await hasVote(ref, me, vote!).catch(() => false)) return done();
			keep();
			throw new Error(`${err.message}${threads.length ? ' Its comments are still on the PR.' : ''} ${CARRY_ON}`);
		}
		const left = missing().length;
		// With every thread there, it was the vote whose answer was lost.
		attempt.voteOpen ||= !left;
		keep();
		const there = threads.length - left;
		const count = threads.length ? ` ${there} of its ${threads.length} comments ${there === 1 ? 'is' : 'are'} posted.` : '';
		throw new Error(`Azure DevOps didn't confirm the review.${count} ${left ? 'The next one' : 'Your vote'} may still appear. ${CARRY_ON}`, { cause: err });
	}
	return done();
}
