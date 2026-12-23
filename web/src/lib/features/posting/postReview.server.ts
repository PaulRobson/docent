import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lineSpan } from '../../types.js';
import { dataDir } from '../../storage/dataDir.server.js';
import { isLocal } from '../../local/ref.js';
import { localReview, type LocalReview } from '../../local/localRepos.server.js';
import { azurePostedSince, postAzureReview } from '../../azure/pr.server.js';
import { isAzure } from '../../azure/ref.js';
import { gh, viewerOn } from '../../github/gh.server.js';
import { githubHost } from '../../github/host.server.js';
import { conversationText, fetchPrFiles, type PrFile } from '../../github/github.server.js';
import { roundConversation } from '../../github/conversation.server.js';
import { chatWithTool } from '../../models/modelProvider.server.js';
import { inLane } from '../../models/lanes.server.js';
import { commentableLines } from '../../github/prDiff.server.js';

// The last step: combining the comments the reviewer kept into one review,
// then posting it. Preparing uses the model; posting doesn't.

export interface Candidate {
	id: string;
	source: 'yours' | 'agent';
	location: string;
	body: string;
	// Whether it can be posted on its lines. The rest can only go in the
	// review's body.
	inline: boolean;
	// The reviewer's questions about it and the answers, when they asked.
	discussion?: string;
	// The reviewer's own words, to post as written.
	asWritten?: boolean;
	// What it assumes, when it rests on something nobody has confirmed.
	speculative?: string;
	// The PR thread that already raises its point.
	onPr?: string;
	severity?: string;
}

// An external reviewer's own overall recommendation.
export interface ReviewerVerdict {
	who: string;
	event: ReviewEvent;
	reason?: string;
}

export interface PreparedComment {
	from: string[];
	body: string;
}

// A candidate's point raised again somewhere else, because the reviewer
// concluded it applies there too.
export interface AlsoComment {
	from: string;
	path: string;
	startLine: number;
	endLine: number;
	body: string;
}

export interface DroppedComment {
	from: string[];
	reason: string;
}

export interface PreparedReview {
	comments: PreparedComment[];
	dropped: DroppedComment[];
	// The review's own text: an overall summary, with the points that can't go
	// on lines written into it.
	body: string;
	// The candidates written into the body.
	inBody: string[];
	also: AlsoComment[];
	// How to submit it, and why, as recommended.
	event?: ReviewEvent;
	eventReason?: string;
}

const REPORT_REVIEW_TOOL = {
	name: 'report_review',
	description: 'Report the review to post.',
	parameters: {
		type: 'object',
		properties: {
			comments: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						from: { type: 'array', items: { type: 'string' }, description: 'Ids of the candidates it covers.' },
						body: { type: 'string' }
					},
					required: ['from', 'body']
				}
			},
			dropped: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						from: { type: 'array', items: { type: 'string' } },
						reason: { type: 'string', description: "Who already raised it, or why it's left out." }
					},
					required: ['from', 'reason']
				}
			},
			also: {
				type: 'array',
				description: "A candidate's point raised again at another place, where the reviewer's conclusion says it applies too.",
				items: {
					type: 'object',
					properties: {
						from: { type: 'string', description: 'The id of the candidate whose point it is.' },
						path: { type: 'string' },
						start_line: { type: 'integer', description: 'New-file line number.' },
						end_line: { type: 'integer', description: 'New-file line number.' },
						body: { type: 'string' }
					},
					required: ['from', 'path', 'start_line', 'end_line', 'body']
				}
			},
			body: { type: 'string' },
			in_body: {
				type: 'array',
				items: { type: 'string' },
				description: 'Ids of the no-lines candidates written into the body.'
			},
			event: { type: 'string', enum: ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'], description: 'How to submit the review.' },
			event_reason: { type: 'string', description: 'What decided it, in a short sentence naming the comment or reviewer.' }
		},
		required: ['comments', 'dropped', 'body', 'in_body', 'event']
	}
};

const SYSTEM_PROMPT = `You are preparing a code review to post on a pull request. You get the \
candidate comments the reviewer has already chosen to post - some they drafted, some from an \
automated review - and everything already said on the PR. Whether each is worth posting is \
decided: keep them all, however minor, except in the two cases below.
- Merge candidates that make the same point about the same lines (overlapping lines of one file) \
into one comment, keeping the clearest wording. A point repeated on other lines is its own comment \
there. A merge that includes one of the reviewer's own candidates is posted on their lines, in \
wording close to theirs.
- Drop a candidate only when its point has already been made in the existing conversation, and \
say who made it. Only drop it if the point really is the same.
Keep every other candidate exactly as written - unless the reviewer discussed it. A discussion \
shows what the reviewer asked about the candidate and what they learned: word the comment in light \
of what it settled, and if it showed the point is wrong or already resolved, drop it with that as \
the reason. Where the discussion ends with the reviewer's conclusion, follow it: it decides \
whether the point is raised and how, and if it says not to raise it, drop it with that as the \
reason. Where it concludes that the point applies somewhere else as well, also add it to "also" \
for each such place, with the file and new-file lines the discussion names: a short comment worded \
for that place, pointing back to the main one.
A candidate marked "as written" is the reviewer's own words: it keeps a comment of its own, \
worded exactly as written, even with no lines or when the point is already on the PR. Merge \
another candidate into it only on the same lines, adding that point briefly after the reviewer's \
words.
A candidate marked already on the PR repeats a thread there: fold what it adds into a reply on \
that thread's lines, or drop it with the thread as the reason if it adds nothing.
A candidate marked speculative rests on an assumption nobody has confirmed: word its comment as a \
question to the author about that assumption, not as a claim that something is wrong.
Candidates marked "no lines" can't be posted as comments on lines. Write each of them, other than \
"as written" ones, into the review's body instead, and list its id in "in_body".
The body is the review's own text, as the reviewer: one to three sentences about the PR overall \
and what the comments add up to, then the points from the "no lines" candidates, each kept to \
its substance. Markdown is fine; no headings, and don't repeat the comments on lines.
Every candidate id goes in exactly one comment's "from", in "in_body", or in "dropped"; an "as \
written" one always in a comment's "from".
Recommend how to submit the review (event): REQUEST_CHANGES when a comment you keep is a blocker or \
major the author has to fix before merging; APPROVE when nothing needs changing - no comments, or \
only nits the author can take or leave; COMMENT otherwise. Where other reviewers gave their own \
overall verdict, weigh it. Say in event_reason what decided it.`;

export function prepareReview(
	owner: string,
	repo: string,
	number: string,
	candidates: Candidate[],
	signal: AbortSignal,
	model?: string,
	verdicts: ReviewerVerdict[] = [],
	round?: number
): Promise<PreparedReview> {
	return inLane(async () => {
		signal.throwIfAborted();
		const conversation = await roundConversation(owner, repo, number, round);
		const listed = candidates
			.map(
				(c) =>
					`Candidate ${c.id} (${c.asWritten ? "the reviewer's, as written" : c.source === 'yours' ? "the reviewer's" : 'automated review'}${c.severity ? `, ${c.severity}` : ''}, ${c.inline ? c.location : `no lines - ${c.location}`}):\n${c.body}${c.speculative ? `\n\nSpeculative - it assumes: ${c.speculative}` : ''}${c.onPr ? `\n\nAlready on the PR: ${c.onPr}` : ''}${c.discussion ? `\n\nThe reviewer discussed it:\n${c.discussion}` : ''}`
			)
			.join('\n\n');
		const call = await chatWithTool(
			[
				{ role: 'system', content: SYSTEM_PROMPT },
				{
					role: 'user',
					content: `Candidate comments:\n\n${listed}\n\nAlready said on the PR:\n\n${conversationText(conversation)}${
						verdicts.length
							? `\n\nOther reviewers' overall verdicts:\n${verdicts.map((v) => `- ${v.who}: ${v.event}${v.reason ? ` - ${v.reason}` : ''}`).join('\n')}`
							: ''
					}`
				}
			],
			REPORT_REVIEW_TOOL,
			signal,
			model
		);
		return settle(candidates, call.arguments as Record<string, unknown>);
	}, model);
}

// Holds the model to its instructions: unknown ids are ignored, a candidate
// can only be used once, and any it didn't mention are kept as they were -
// nothing the reviewer ticked disappears without a reason shown.
function settle(candidates: Candidate[], raw: Record<string, unknown>): PreparedReview {
	const known = new Set(candidates.map((c) => c.id));
	const used = new Set<string>();
	const take = (ids: unknown): string[] =>
		(Array.isArray(ids) ? ids : [])
			.filter((id): id is string => typeof id === 'string' && known.has(id) && !used.has(id))
			.map((id) => {
				used.add(id);
				return id;
			});

	const inBody = take(raw.in_body).filter((id) => {
		// Only no-lines candidates belong in the body; anything else stays a
		// comment on its lines.
		if (candidates.find((c) => c.id === id)?.inline) {
			used.delete(id);
			return false;
		}
		return true;
	});
	const comments: PreparedComment[] = [];
	for (const entry of Array.isArray(raw.comments) ? raw.comments : []) {
		const { from, body } = (entry ?? {}) as { from?: unknown; body?: unknown };
		const ids = take(from);
		if (ids.length > 0 && typeof body === 'string' && body.trim()) comments.push({ from: ids, body: body.trim() });
		else ids.forEach((id) => used.delete(id));
	}
	const dropped: DroppedComment[] = [];
	for (const entry of Array.isArray(raw.dropped) ? raw.dropped : []) {
		const { from, reason } = (entry ?? {}) as { from?: unknown; reason?: unknown };
		const ids = take(from);
		if (ids.length > 0) dropped.push({ from: ids, reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'Left out.' });
	}
	// Each names a candidate it repeats and a place; the page checks the
	// place against the diff.
	const also: AlsoComment[] = (Array.isArray(raw.also) ? raw.also : []).flatMap((entry): AlsoComment[] => {
		const { from, path, start_line, end_line, body } = (entry ?? {}) as Record<string, unknown>;
		if (typeof from !== 'string' || !known.has(from) || typeof path !== 'string' || !path.trim()) return [];
		if (!Number.isInteger(start_line) || !Number.isInteger(end_line) || typeof body !== 'string' || !body.trim()) return [];
		const [a, b] = [start_line as number, end_line as number].sort((x, y) => x - y);
		return [{ from, path: path.trim(), startLine: a, endLine: b, body: body.trim() }];
	});
	let body = typeof raw.body === 'string' ? raw.body.trim() : '';
	for (const candidate of candidates) {
		if (used.has(candidate.id)) continue;
		// Missed by the model: kept as written, where it can go.
		if (candidate.inline) {
			comments.push({ from: [candidate.id], body: candidate.body });
		} else {
			body = [body, candidate.body].filter(Boolean).join('\n\n');
			inBody.push(candidate.id);
		}
	}
	const event = raw.event === 'APPROVE' || raw.event === 'REQUEST_CHANGES' || raw.event === 'COMMENT' ? raw.event : undefined;
	const eventReason = typeof raw.event_reason === 'string' && raw.event_reason.trim() ? raw.event_reason.trim() : undefined;
	return { comments, dropped, body, inBody, also, ...(event ? { event } : {}), ...(eventReason ? { eventReason } : {}) };
}

export const fetchViewer = viewerOn;

// The reviewer's latest review on the PR submitted since a time, if any. A
// post that fails without a clear answer (the connection dropped, say) may
// still have gone through, and this is how to tell. A local branch's is
// the newest file saved for it since then.
export async function findReviewSince(owner: string, repo: string, number: string, since: number): Promise<string | null> {
	if (isLocal(owner)) return savedSince(repo, number, since);
	if (isAzure(owner)) return azurePostedSince({ owner, repo, number }, since);
	const [viewer, stdout] = await Promise.all([
		fetchViewer(owner, repo),
		gh(['api', '--paginate', `repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`])
	]);
	const reviews = JSON.parse(stdout) as { user: { login?: string } | null; submitted_at: string | null; html_url: string }[];
	const mine = reviews
		.filter((r) => r.user?.login === viewer && r.submitted_at && Date.parse(r.submitted_at) >= since)
		.sort((a, b) => Date.parse(b.submitted_at!) - Date.parse(a.submitted_at!));
	return mine[0]?.html_url ?? null;
}

// The reviewer's pending review on the PR, if they have one. GitHub allows
// only one at a time, so another can't be left until it's submitted. Azure
// DevOps has none.
export async function findPendingReview(owner: string, repo: string, number: string): Promise<string | null> {
	if (isLocal(owner) || isAzure(owner)) return null;
	const [viewer, stdout] = await Promise.all([
		fetchViewer(owner, repo),
		gh(['api', '--paginate', `repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`])
	]);
	const reviews = JSON.parse(stdout) as { user: { login?: string } | null; state: string; html_url: string }[];
	return reviews.find((r) => r.user?.login === viewer && r.state === 'PENDING')?.html_url ?? null;
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface CommentToPost {
	body: string;
	path?: string;
	start?: { side: 'old' | 'new'; line: number };
	end?: { side: 'old' | 'new'; line: number };
}

interface InlineComment {
	path: string;
	body: string;
	line: number;
	side: 'LEFT' | 'RIGHT';
	start_line?: number;
	start_side?: 'LEFT' | 'RIGHT';
}

// Without an event, the review is left pending: only the reviewer sees it,
// and they submit it on GitHub, choosing the outcome there.
export interface ReviewPayload {
	event?: ReviewEvent;
	body: string;
	comments: InlineComment[];
}

const githubSide = (side: 'old' | 'new') => (side === 'old' ? 'LEFT' : 'RIGHT');

function describeLocation(comment: CommentToPost): string {
	if (!comment.path) return '';
	if (!comment.start || !comment.end) return `**\`${comment.path}\`:** `;
	const lines = lineSpan(comment.start.line, comment.end.line);
	return `**\`${comment.path}\`, ${lines}:** `;
}

// Builds exactly what gets sent. Comments on lines in the diff go inline;
// the rest go in the review's text, since GitHub can only attach inline
// comments to lines in the diff: those on the PR as a whole lead it, being
// the reviewer's own word on the PR, and those on expanded lines or a whole
// file follow the summary. The PR's files at its head, unless others are given.
export async function buildReviewPayload(
	owner: string,
	repo: string,
	number: string,
	event: ReviewEvent | undefined,
	summary: string,
	comments: CommentToPost[],
	prFiles?: PrFile[]
): Promise<ReviewPayload> {
	const files = prFiles ?? (await fetchPrFiles(owner, repo, number));
	const inline: InlineComment[] = [];
	const lead: string[] = [];
	const inBody: string[] = [];
	for (const comment of comments) {
		const file = comment.path ? files.find((f) => f.filename === comment.path) : undefined;
		const { start, end } = comment;
		if (file && start && end) {
			const lines = commentableLines(file);
			if (lines[start.side].has(start.line) && lines[end.side].has(end.line)) {
				const single = start.side === end.side && start.line === end.line;
				inline.push({
					path: file.filename,
					body: comment.body,
					line: end.line,
					side: githubSide(end.side),
					...(single ? {} : { start_line: start.line, start_side: githubSide(start.side) })
				});
				continue;
			}
		}
		if (comment.path) inBody.push(`${describeLocation(comment)}${comment.body}`);
		else lead.push(comment.body);
	}
	const body = [...lead, summary.trim(), ...inBody].filter(Boolean).join('\n\n');
	return { ...(event ? { event } : {}), body, comments: inline };
}

// `gh api` with a JSON body on stdin.
function ghWithInput(args: string[], input: unknown): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const child = spawn('gh', ['api', ...args, '--input', '-']);
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (chunk) => (stdout += chunk));
		child.stderr.on('data', (chunk) => (stderr += chunk));
		child.on('error', reject);
		child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || stdout.trim() || `gh exited with ${code}`))));
		child.stdin.end(JSON.stringify(input));
	});
}

export async function postReviewPayload(owner: string, repo: string, number: string, payload: ReviewPayload): Promise<{ url: string }> {
	if (isAzure(owner)) return postAzureReview({ owner, repo, number }, payload);
	const created = JSON.parse(await ghWithInput(['--method', 'POST', `repos/${owner}/${repo}/pulls/${number}/reviews`], payload)) as {
		html_url?: string;
	};
	return { url: created.html_url ?? `https://${githubHost()}/${owner}/${repo}/pull/${number}` };
}

// A local branch's review is saved to a Markdown file in Docent's data
// folder instead, never into the repo, so the working tree stays as it was.

const OUTCOMES: Record<ReviewEvent, string> = { COMMENT: 'Comment', APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes' };

const sideOf = (side: 'LEFT' | 'RIGHT') => (side === 'LEFT' ? 'old' : 'new');

export function reviewMarkdown(review: LocalReview, payload: ReviewPayload): string {
	const about = [
		`- Repo: ${review.path}`,
		`- Branch: ${review.branch}`,
		`- Base: ${review.base}`,
		`- Head: ${review.head}`,
		`- Outcome: ${payload.event ? OUTCOMES[payload.event] : 'Pending'}`
	];
	const comments = payload.comments.map((c) => {
		const sides = c.start_side && c.start_side !== c.side ? `${sideOf(c.start_side)} to ${sideOf(c.side)}` : sideOf(c.side);
		return `### ${c.path}, ${lineSpan(c.start_line ?? c.line, c.line)} (${sides})\n\n${c.body}`;
	});
	const parts = [`# Review of ${review.branch}`, about.join('\n'), payload.body.trim(), ...(comments.length ? ['## Comments', ...comments] : [])];
	return `${parts.filter(Boolean).join('\n\n')}\n`;
}

const savedDir = (slug: string, id: string) => dataDir('reviews', slug, id);

export function reviewFileName(branch: string, at: Date, n = 1): string {
	const pad = (v: number) => String(v).padStart(2, '0');
	const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
	return `${branch.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60)}-${stamp}${n > 1 ? `-${n}` : ''}.md`;
}

// Saves the review, as read at `head`, to a new file, never over another,
// and gives its path.
export function saveReview(slug: string, id: string, head: string, payload: ReviewPayload): { url: string } {
	const review = { ...localReview(slug, id), head };
	const text = reviewMarkdown(review, payload);
	const dir = savedDir(slug, id);
	mkdirSync(dir, { recursive: true });
	const at = new Date();
	for (let n = 1; ; n++) {
		const file = join(dir, reviewFileName(review.branch, at, n));
		try {
			writeFileSync(file, text, { flag: 'wx' });
			return { url: file };
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
		}
	}
}

// localReview throws for a review that isn't registered, so only a
// registered review's folder is read.
function savedSince(slug: string, id: string, since: number): string | null {
	localReview(slug, id);
	const dir = savedDir(slug, id);
	if (!existsSync(dir)) return null;
	const saved = readdirSync(dir)
		.filter((name) => name.endsWith('.md'))
		.map((name) => ({ file: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
		.filter((f) => f.at >= since)
		.sort((a, b) => b.at - a.at);
	return saved[0]?.file ?? null;
}
