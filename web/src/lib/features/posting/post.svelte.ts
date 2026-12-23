import { readOk, sendJson, prUrl } from '../../api/client';
import { isAzure } from '../../azure/ref';
import { groupsOf, isShown, reviewerName } from '../panel/findings';
import type { Hunk } from '../reading/diff/parse';
import type { PrSession } from '../../session/session.svelte';
import {
	lineSpan,
	type AutoMerge,
	type FeedbackItem,
	type Job,
	type LineRef,
	type ReviewComment,
	type ReviewDraft,
	type ReviewEvent,
	type ReviewPayload
} from '../../types';

// Posting the review: preparing it from what's kept (comments making the same
// point merged, anything already said on the PR set aside), wording it, and
// sending it to GitHub. The prepared review is saved in the record.

const inHunks = (hunks: Hunk[], ref: LineRef) =>
	hunks.some((h) => h.rows.some((r) => (ref.side === 'new' ? r.kind !== 'del' && r.new === ref.line : r.kind !== 'add' && r.old === ref.line)));

export class ReviewPost {
	readonly #session: PrSession;
	// Preparing is a job on the backend, kept in the round: running, or
	// failed. This covers asking for it, before the job's there.
	#asking = $state<{ pending?: boolean; error?: string }>({});
	readonly prepareStatus = $derived.by((): { pending?: boolean; error?: string } => {
		const job = this.#session.record.jobs?.prepare;
		if (job?.status === 'running') return { pending: true };
		if (job?.status === 'failed') return { error: job.error };
		return this.#asking;
	});
	// Who's reviewing and who wrote the PR: GitHub won't let you approve or
	// request changes on your own PR. And whether auto-merge is on, which
	// approving can set off.
	people = $state<{ viewer: string; author: string; autoMerge: AutoMerge | null } | null>(null);
	// Your own PR, where the host limits its review to a comment. Azure DevOps
	// lets you vote on yours.
	readonly ownPr = $derived.by(() => !isAzure(this.#session.ref.owner) && !!this.people?.viewer && this.people.viewer === this.people.author);
	showDropped = $state(false);

	constructor(session: PrSession) {
		this.#session = session;
	}

	get draft(): ReviewDraft | undefined {
		return this.#session.record.review;
	}

	// Everything kept for the review: your comments, and the panel's findings.
	// A finding not yet confirmed goes in as the panel left it: kept, unless
	// the editor suggested skipping it.
	readonly candidates = $derived.by(() => {
		const { feedback } = this.#session.record;
		const { joined } = groupsOf(this.#session.record);
		// A group goes in once, as its lead.
		return Object.entries(feedback).flatMap(([source, draft]) =>
			(draft?.items ?? [])
				.filter((item) => item.included && (!source.startsWith('agent-') || isShown(item)) && !joined(source, item))
				.map((item) => ({ item, source }))
		);
	});

	// Whether what's kept has changed since the review was prepared.
	readonly stale = $derived.by(() => {
		const draft = this.draft;
		if (!draft || draft.posted) return false;
		const ids = this.candidates.map((c) => c.item.id);
		return ids.length !== draft.basedOn.length || ids.some((id) => !draft.basedOn.includes(id));
	});

	// GitHub takes a comment on lines only if they're in the PR's diff as it
	// stands: not lines the reviewer expanded, and not a whole file.
	isInline(comment: Pick<ReviewComment, 'path' | 'start' | 'end'>): boolean {
		const hunks = comment.path ? this.#session.hunks.get(comment.path) : undefined;
		return !!hunks && !!comment.start && !!comment.end && inHunks(hunks, comment.start) && inHunks(hunks, comment.end);
	}

	#url(path: string) {
		return `${prUrl(this.#session.ref)}/review/${path}`;
	}

	#save(review: ReviewDraft | undefined) {
		return this.#session.update((r) => {
			r.review = review;
		});
	}

	loadPeople() {
		if (this.people) return;
		fetch(this.#url('viewer'))
			.then((res) => readOk<{ viewer: string; author: string; autoMerge: AutoMerge | null }>(res))
			.then((people) => (this.people = people))
			.catch(() => {});
	}

	async prepare() {
		const candidates = this.candidates;
		this.#asking = { pending: true };
		try {
			const res = await sendJson(this.#url('prepare'), {
				model: this.#session.record.model,
				candidates: candidates.map(({ item, source }) => ({
					id: item.id,
					source: source === 'yours' ? 'yours' : 'agent',
					location: item.path ? `${item.path}${item.start && item.end ? ` ${describeLines(item.start, item.end)}` : ''}` : 'the PR as a whole',
					body: item.body,
					inline: this.isInline(item),
					...(item.asWritten ? { asWritten: true } : {}),
					...(item.speculative ? { speculative: item.speculative } : {}),
					...(item.onPr ? { onPr: item.onPr } : {}),
					...(item.severity ? { severity: item.severity } : {}),
					...this.#discussionOf(source, item)
				})),
				// External reviewers' own overall recommendations, to weigh.
				verdicts: this.#session.record.agentReviewers.flatMap((a) =>
					a.lastRun?.verdict ? [{ who: reviewerName(this.#session.record, a.id), ...a.lastRun.verdict }] : []
				),
				input: { candidates: candidates.map(({ item }) => item.id) },
				...(this.#session.round !== null ? { round: this.#session.round } : {})
			});
			await readOk(res);
			await this.#session.reload();
			this.#asking = {};
			this.#session.watch();
		} catch (err) {
			this.#asking = { error: (err as Error).message };
		}
	}

	// A prepared review the backend has finished, made the round's own: placed
	// on the lines of the items it came from, and the job cleared.
	async applyPrepared(job: Job) {
		const ids = (job.input as { candidates?: string[] } | undefined)?.candidates ?? [];
		const candidates = ids.flatMap((id) => this.candidates.filter((c) => c.item.id === id));
		const prepared = job.result as {
			comments: { from: string[]; body: string }[];
			dropped: { from: string[]; reason: string }[];
			body: string;
			event?: ReviewEvent;
			eventReason?: string;
			also?: { from: string; path: string; startLine: number; endLine: number; body: string }[];
		};
		// The suggestion, where GitHub allows it: not approving or requesting
		// changes on your own PR.
		const own = this.ownPr;
		const suggested = prepared.event ? { event: prepared.event, reason: prepared.eventReason } : undefined;
		const byId = new Map(candidates.map((c) => [c.item.id, c.item]));
		const yours = new Set(candidates.filter((c) => c.source === 'yours').map((c) => c.item.id));
		const place = (item: FeedbackItem | undefined) => ({ path: item?.path, start: item?.start, end: item?.end });
		const alone = (i: FeedbackItem) => ({ id: crypto.randomUUID(), body: i.body, included: true, from: [i.id], ...place(i) });
		const comments = prepared.comments.flatMap(({ from, body }) => {
			const items = from.map((id) => byId.get(id)).filter((i): i is FeedbackItem => !!i);
			const own = items.find((i) => i.asWritten) ?? items.find((i) => yours.has(i.id));
			if (!own) {
				// Sits on the lines of the first item it came from that has any.
				return [{ id: crypto.randomUUID(), body, included: true, from, ...place(items.find((i) => i.path)) }];
			}
			// With one of yours in it, it stays on your lines, whatever the
			// model listed first. Anything folded in from other lines goes back
			// to being its own comment there, in its own words.
			const apart = items.filter((i) => !sameLines(i, own));
			const kept = items.filter((i) => !apart.includes(i));
			// Comments you wrote go out in your words: reworded, they're
			// put back as you wrote them.
			const written = kept.filter((i) => i.asWritten);
			const words = written.every((i) => body.includes(i.body)) ? body : written.map((i) => i.body).join('\n\n');
			return [{ id: crypto.randomUUID(), body: words, included: true, from: kept.map((i) => i.id), ...place(own) }, ...apart.map(alone)];
		});
		// A point concluded to apply elsewhere too, raised there as well, in a
		// file the PR changes.
		const also = (prepared.also ?? [])
			.filter((a) => this.#session.files.some((f) => f.filename === a.path))
			.map((a) => ({
				id: crypto.randomUUID(),
				body: a.body,
				included: true,
				from: [a.from],
				path: a.path,
				start: { side: 'new' as const, line: a.startLine },
				end: { side: 'new' as const, line: a.endLine }
			}));
		// Comments you wrote are never left out, however already said.
		const placed = new Set(comments.flatMap((c) => c.from));
		const missed = candidates.filter((c) => c.item.asWritten && !placed.has(c.item.id)).map((c) => c.item);
		const review: ReviewDraft = {
			preparedAt: Date.now(),
			basedOn: candidates.map((c) => c.item.id),
			comments: [...comments, ...missed.map(alone), ...also],
			dropped: prepared.dropped.map((d) => ({ ...d, from: d.from.filter((id) => !missed.some((i) => i.id === id)) })).filter((d) => d.from.length),
			summary: prepared.body,
			event: suggested && !(own && suggested.event !== 'COMMENT') ? suggested.event : (this.draft?.event ?? 'COMMENT'),
			...(suggested ? { suggested } : {}),
			summaryLeftOut: this.draft?.summaryLeftOut
		};
		// Once: another page may have made it its own already.
		await this.#session.update((r) => {
			if (r.jobs?.prepare?.status !== 'done' || r.jobs.prepare.startedAt !== job.startedAt) return;
			r.review = review;
			delete r.jobs.prepare;
		});
	}

	// What was said about a finding: the reviewer's questions and the
	// answers, and the other reviewers who raised the same point.
	#discussionOf(source: string, item: FeedbackItem): { discussion?: string } {
		const talk = (item.messages ?? []).map((m) => `${m.conclusion ? "Reviewer's conclusion" : m.role === 'user' ? 'Reviewer' : 'Answer'}: ${m.text}`);
		const others = groupsOf(this.#session.record)
			.membersOf(source, item.id)
			.map((m) => `Another reviewer raised the same point: ${m.item.body}`);
		const parts = [...others, ...talk];
		return parts.length ? { discussion: parts.join('\n\n') } : {};
	}

	change(update: (draft: ReviewDraft) => ReviewDraft) {
		const draft = this.draft;
		if (draft) this.#save(update(draft)).catch(() => {});
	}

	setComment(id: string, change: Partial<ReviewComment>) {
		this.change((d) => ({ ...d, comments: d.comments.map((c) => (c.id === id ? { ...c, ...change } : c)) }));
	}

	// Kept feedback set aside as already said, back in the review as it was.
	// With no lines in the diff to sit on, it joins the review's text.
	restoreDropped(index: number) {
		const items = new Map(this.candidates.map((c) => [c.item.id, c.item]));
		this.change((d) => {
			const sources = d.dropped[index].from.map((id) => items.get(id)).filter((i): i is FeedbackItem => !!i);
			const dropped = d.dropped.filter((_, i) => i !== index);
			if (!sources.length) return { ...d, dropped };
			const anchor = sources.find((i) => i.path);
			const text = sources.map((i) => i.body).join('\n\n');
			if (!anchor || !this.isInline(anchor)) {
				return { ...d, dropped, summary: [d.summary.trim(), text].filter(Boolean).join('\n\n'), summaryLeftOut: false };
			}
			const comment = {
				id: crypto.randomUUID(),
				body: text,
				included: true,
				from: sources.map((i) => i.id),
				path: anchor.path,
				start: anchor.start,
				end: anchor.end
			};
			return { ...d, dropped, comments: [...d.comments, comment] };
		});
	}

	#send(draft: ReviewDraft, dryRun: boolean, pending: boolean) {
		return sendJson(this.#url('post'), {
			dryRun,
			pending,
			event: draft.event,
			summary: draft.summaryLeftOut ? '' : draft.summary,
			comments: draft.comments.filter((c) => c.included && c.body.trim()).map(({ body, path, start, end }) => ({ body, path, start, end })),
			...(this.#session.round !== null ? { round: this.#session.round } : this.#session.meta?.head ? { head: this.#session.meta.head } : {})
		});
	}

	// Exactly what posting would send, without sending it. For an approval,
	// whether auto-merge is on as of now.
	async preview(pending = false): Promise<{ payload: ReviewPayload; autoMerge: AutoMerge | null }> {
		if (!this.draft) throw new Error('Nothing prepared yet.');
		const res = await readOk<{ payload: ReviewPayload; autoMerge?: AutoMerge | null }>(await this.#send(this.draft, true, pending));
		const autoMerge = res.autoMerge ?? null;
		if (res.payload.event === 'APPROVE' && this.people) this.people = { ...this.people, autoMerge };
		return { payload: res.payload, autoMerge };
	}

	#pendingReview() {
		return fetch(this.#url('pending'))
			.then((res) => readOk<{ url: string | null }>(res))
			.then((r) => r.url);
	}

	// Pending leaves the review on GitHub for the reviewer to add to and
	// submit there. A local branch's review is saved to a file instead, never
	// pending.
	async post({ pending = false } = {}) {
		const draft = this.draft;
		if (!draft) return;
		if (this.#session.local) pending = false;
		// GitHub allows one pending review at a time; one found after a failed
		// post is then this one.
		if (pending && (await this.#pendingReview())) {
			throw new Error('You already have a pending review on this PR. Submit or discard it on GitHub first.');
		}
		// A little before now, allowing for the clocks here and at GitHub.
		const since = Date.now() - 30_000;
		try {
			const { url } = await readOk<{ url: string }>(await this.#send(draft, false, pending));
			await this.#save({ ...draft, posted: { at: Date.now(), url, ...(pending ? { pending } : {}) } });
			if (!pending) this.setComplete(true);
		} catch (err) {
			// The post can succeed and its answer still be lost on the way back.
			// Only report a failure once GitHub confirms nothing arrived.
			const found = await (
				pending
					? this.#pendingReview()
					: fetch(`${this.#url('posted-since')}?since=${since}`)
							.then((res) => readOk<{ url: string | null }>(res))
							.then((r) => r.url)
			).catch(() => null);
			if (!found) throw err;
			await this.#save({ ...draft, posted: { at: Date.now(), url: found, ...(pending ? { pending } : {}) } });
			if (!pending) this.setComplete(true);
		}
	}

	// A round is done once its review is posted, or it's finished without
	// posting; it then moves out of the way on the start page. One left
	// pending on GitHub is marked done by hand, once it's submitted there.
	// Only one finished without posting is reopened: a posted review is the
	// round's, and a follow-up goes in a new round.
	setComplete(complete: boolean) {
		this.#session
			.update((r) => {
				r.completedAt = complete ? Date.now() : undefined;
			})
			.catch(() => {});
	}

	startOver() {
		this.#save(undefined).catch(() => {});
	}
}

// Whether two comments are about the same lines: overlapping lines of one
// file, the same whole file, or both about the PR as a whole.
function sameLines(a: Pick<FeedbackItem, 'path' | 'start' | 'end'>, b: Pick<FeedbackItem, 'path' | 'start' | 'end'>): boolean {
	if (a.path !== b.path) return false;
	if (!a.start || !a.end || !b.start || !b.end) return !a.start && !b.start;
	return a.end.side === b.end.side && a.start.line <= b.end.line && b.start.line <= a.end.line;
}

export function describeLines(start: LineRef, end: LineRef): string {
	return lineSpan(start.line, end.line);
}
