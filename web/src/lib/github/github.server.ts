import { changesBetween, filesWithWords } from './repoCache.server.js';
import { filesInDiff } from './diffFiles.js';
import { gh, mergeBase, pull } from './gh.server.js';
import { isLocal } from '../local/ref.js';
import { localRepo, localReview } from '../local/localRepos.server.js';
import { checkRef, localCommits, localFileAt, localFiles, localGit, localHead } from '../local/localGit.server.js';
import { azureConversation, azureFileAt, azureStatus } from '../azure/pr.server.js';
import { isAzure } from '../azure/ref.js';
import { roundRecord } from '../storage/rounds.server.js';

export type { PrFile, PrMeta } from '../types.js';
import type { PrFile, PrMeta, ReviewRange } from '../types.js';

export async function fetchPrFiles(owner: string, repo: string, number: string): Promise<PrFile[]> {
	if (isLocal(owner)) return localFiles(repo, number);
	if (isAzure(owner)) {
		const { base, head } = await pull(owner, repo, number);
		return changesBetween(owner, repo, await mergeBase(owner, repo, number, base, head), head);
	}
	const stdout = await gh(['api', '--paginate', `repos/${owner}/${repo}/pulls/${number}/files?per_page=100`]);

	const files = JSON.parse(stdout) as PrFile[];
	// GitHub leaves a file's patch out of this list when its diff is large,
	// though the PR's whole diff still has it. A binary file has no lines
	// changed, and no patch either way.
	if (files.some((f) => !f.patch && f.additions + f.deletions > 0)) {
		const patches = await fetchPrPatches(owner, repo, number).catch(() => new Map<string, string>());
		for (const f of files) if (!f.patch) f.patch = patches.get(f.filename);
	}
	// GitHub refuses the whole diff of a very large PR: the rest come from
	// the repo cache.
	const missing = files.filter((f) => !f.patch && f.additions + f.deletions > 0);
	if (missing.length) {
		const cached = await cachedPatches(
			owner,
			repo,
			number,
			missing.map((f) => f.filename)
		).catch(() => new Map<string, string>());
		for (const f of missing) f.patch = cached.get(f.filename);
	}
	return files;
}

async function cachedPatches(owner: string, repo: string, number: string, paths: string[]): Promise<Map<string, string>> {
	const { base, head } = await pull(owner, repo, number);
	const files = await changesBetween(owner, repo, await mergeBase(owner, repo, number, base, head), head, paths);
	return new Map(files.flatMap((f) => (f.patch ? [[f.filename, f.patch] as const] : [])));
}

// Each file's hunks from the PR's whole diff, by its path at the head (or
// its old path, for a deleted file). GitHub refuses the whole diff for a
// very large PR, and those files stay without one.
async function fetchPrPatches(owner: string, repo: string, number: string): Promise<Map<string, string>> {
	const stdout = await gh(['api', '-H', 'Accept: application/vnd.github.diff', `repos/${owner}/${repo}/pulls/${number}`]);
	return new Map(filesInDiff(stdout).flatMap((f) => (f.patch ? [[f.filename, f.patch] as const] : [])));
}

export async function fetchPrMeta(owner: string, repo: string, number: string): Promise<PrMeta> {
	const { title, body, htmlUrl, author, head } = await pull(owner, repo, number);
	if (isLocal(owner)) {
		const { branch, base, path } = localReview(repo, number);
		return { title, body, htmlUrl, head, local: { branch, base, path } };
	}
	return { title, body, htmlUrl, ...(author ? { author } : {}), head };
}

export interface ConversationEntry {
	author: string;
	body: string;
	createdAt: string;
	// The review a comment was posted in, as `r<id>`.
	review?: string;
}

export interface ReviewEntry extends ConversationEntry {
	id: string;
	state: string;
}

export interface InlineThread {
	path: string;
	entries: ConversationEntry[];
}

// Everything said on the PR, keeping enough structure (who the PR author is,
// when things were said, which inline replies belong together) for the model
// to tell a reviewer's point from the author's response to it.
export interface PrConversation {
	prAuthor: string;
	reviews: ReviewEntry[];
	comments: ConversationEntry[];
	threads: InlineThread[];
}

// The conversation without some reviews: each one's body, the threads it
// started, its replies in others' threads, and, on Azure DevOps, its comments
// on the PR as a whole.
export function withoutReviews(conversation: PrConversation, leftOut: string[]): PrConversation {
	if (!leftOut.length) return conversation;
	const out = (e: ConversationEntry) => !!e.review && leftOut.includes(e.review);
	return {
		...conversation,
		reviews: conversation.reviews.filter((r) => !leftOut.includes(r.id)),
		comments: conversation.comments.filter((c) => !out(c)),
		threads: conversation.threads.filter((t) => !(t.entries[0] && out(t.entries[0]))).map((t) => ({ ...t, entries: t.entries.filter((e) => !out(e)) }))
	};
}

// What's been said on a PR, as text for a model to read.
export function conversationText(conversation: PrConversation): string {
	const parts = [
		...conversation.reviews.filter((r) => r.body).map((r) => `Review by ${r.author} (${r.state}):\n${r.body}`),
		...conversation.comments.map((c) => `Comment by ${c.author}:\n${c.body}`),
		...conversation.threads.map((t) => `Thread on ${t.path}:\n${t.entries.map((e) => `${e.author}: ${e.body}`).join('\n')}`)
	];
	return parts.length > 0 ? parts.join('\n\n') : "Nothing's been said on this PR yet.";
}

interface RawUser {
	login?: string;
}

interface RawReview {
	id: number;
	user: RawUser | null;
	body: string | null;
	state: string;
	submitted_at: string | null;
}

interface RawInlineComment {
	id: number;
	in_reply_to_id?: number;
	pull_request_review_id?: number | null;
	user: RawUser | null;
	path: string;
	body: string;
	created_at: string;
}

interface RawIssueComment {
	user: RawUser | null;
	body: string | null;
	created_at: string;
}

export async function fetchPrConversation(owner: string, repo: string, number: string): Promise<PrConversation> {
	if (isLocal(owner)) return { prAuthor: '', reviews: [], comments: [], threads: [] };
	if (isAzure(owner)) return azureConversation({ owner, repo, number });
	const [prAuthorRes, reviewsRes, inlineRes, issueCommentsRes] = await Promise.all([
		pull(owner, repo, number).then((p) => p.author ?? ''),
		gh(['api', '--paginate', `repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`]),
		gh(['api', '--paginate', `repos/${owner}/${repo}/pulls/${number}/comments?per_page=100`]),
		gh(['api', '--paginate', `repos/${owner}/${repo}/issues/${number}/comments?per_page=100`])
	]);

	const rawReviews = JSON.parse(reviewsRes) as RawReview[];
	const rawInline = JSON.parse(inlineRes) as RawInlineComment[];
	const rawIssueComments = JSON.parse(issueCommentsRes) as RawIssueComment[];
	const login = (user: RawUser | null) => user?.login ?? 'unknown';

	// A bare "commented" review with no body is just the envelope GitHub
	// creates around inline comments, which are captured in threads instead.
	const reviews: ReviewEntry[] = rawReviews
		.filter((r) => r.body || (r.state !== 'COMMENTED' && r.state !== 'PENDING'))
		.map((r) => ({
			id: `r${r.id}`,
			author: login(r.user),
			body: r.body ?? '',
			state: r.state,
			createdAt: r.submitted_at ?? ''
		}));

	// GitHub points every reply at the thread's first comment, so the root id
	// groups a whole inline thread.
	const threadsByRoot = new Map<number, InlineThread>();
	for (const c of [...rawInline].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
		const root = c.in_reply_to_id ?? c.id;
		if (!threadsByRoot.has(root)) threadsByRoot.set(root, { path: c.path, entries: [] });
		threadsByRoot.get(root)!.entries.push({
			author: login(c.user),
			body: c.body,
			createdAt: c.created_at,
			...(c.pull_request_review_id ? { review: `r${c.pull_request_review_id}` } : {})
		});
	}

	const comments: ConversationEntry[] = rawIssueComments
		.filter((c) => c.body)
		.map((c) => ({ author: login(c.user), body: c.body ?? '', createdAt: c.created_at }));

	return {
		prAuthor: prAuthorRes,
		reviews,
		comments,
		threads: [...threadsByRoot.values()]
	};
}

export async function fetchPrBaseSha(owner: string, repo: string, number: string): Promise<string> {
	return (await pull(owner, repo, number)).base;
}

// The commit the PR's old content is read at: GitHub's base, or for a local
// branch or an Azure DevOps PR where its head left the base, as its diff
// starts there. An earlier round of one of those reads where the head it was
// reviewed at left it, and a round of some commits where its last commit
// left it.
export async function fetchPrOldSha(owner: string, repo: string, number: string, round?: number): Promise<string> {
	const { base, head } = await pull(owner, repo, number);
	if (!isLocal(owner) && !isAzure(owner)) return base;
	const { range, preparedHead } = roundRecord(owner, repo, number, round) as { range?: ReviewRange; preparedHead?: string };
	return mergeBase(owner, repo, number, base, range?.to ?? (round === undefined ? head : (preparedHead ?? head)));
}

export async function fetchPrHeadSha(owner: string, repo: string, number: string): Promise<string> {
	return (await pull(owner, repo, number)).head;
}

export async function fetchFileContentAtRef(owner: string, repo: string, ref: string, path: string): Promise<string | null> {
	if (isLocal(owner)) return localFileAt(localRepo(repo), ref, path);
	if (isAzure(owner)) return azureFileAt(owner, repo, ref, path);
	const encodedPath = path
		.split('/')
		.map((segment) => encodeURIComponent(segment))
		.join('/');

	try {
		const stdout = await gh(['api', `repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`]);

		const data = JSON.parse(stdout) as { content?: string; encoding?: string };
		if (!data.content) return null;

		return Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf-8').toString('utf-8');
	} catch {
		return null;
	}
}

// An open PR the reviewer is part of: asked to review it, has reviewed it,
// or wrote it.
export interface InvolvedPr {
	owner: string;
	repo: string;
	number: string;
	title: string;
	url: string;
	author?: string;
	updatedAt: string;
	createdAt: string;
	isDraft: boolean;
	// GitHub's verdict so far, and each reviewer's latest review.
	decision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
	reviews: { state: string; author?: string }[];
	mine: boolean;
	// Its review threads not yet resolved, of the first hundred.
	unresolved: number;
}

const PR_FIELDS = `number title url updatedAt createdAt isDraft
        repository { nameWithOwner }
        author { login }
        reviewDecision
        latestReviews(first: 20) { nodes { state author { login } } }
        reviewThreads(first: 100) { nodes { isResolved } }`;

// Open PRs the reviewer is asked to review by name (not through a team),
// has reviewed, or wrote - one query, three searches.
export async function fetchInvolvedPrs(): Promise<InvolvedPr[]> {
	const search = (q: string) => `search(query: "${q} archived:false", type: ISSUE, first: 50) { nodes { ... on PullRequest { ${PR_FIELDS} } } }`;
	const query = `query {
    requested: ${search('is:pr is:open user-review-requested:@me')}
    reviewed: ${search('is:pr is:open reviewed-by:@me')}
    mine: ${search('is:pr is:open author:@me')}
  }`;
	const stdout = await gh(['api', 'graphql', '-f', `query=${query}`]);
	type Node = {
		number: number;
		title: string;
		url: string;
		updatedAt: string;
		createdAt: string;
		isDraft: boolean;
		repository: { nameWithOwner: string };
		author: { login: string } | null;
		reviewDecision: InvolvedPr['decision'];
		latestReviews: { nodes: { state: string; author: { login: string } | null }[] };
		reviewThreads: { nodes: { isResolved: boolean }[] };
	};
	const data = JSON.parse(stdout).data ?? {};
	const byKey = new Map<string, InvolvedPr>();
	for (const [group, mine] of [
		['requested', false],
		['reviewed', false],
		['mine', true]
	] as const) {
		for (const n of (data[group]?.nodes ?? []) as Node[]) {
			if (!n?.repository) continue;
			const [owner, repo] = n.repository.nameWithOwner.split('/');
			const key = `${owner}/${repo}/${n.number}`;
			const existing = byKey.get(key);
			if (existing) {
				existing.mine ||= mine;
				continue;
			}
			byKey.set(key, {
				owner,
				repo,
				number: String(n.number),
				title: n.title,
				url: n.url,
				author: n.author?.login,
				updatedAt: n.updatedAt,
				createdAt: n.createdAt,
				isDraft: n.isDraft,
				decision: n.reviewDecision,
				reviews: n.latestReviews.nodes.map((r) => ({ state: r.state, author: r.author?.login })),
				mine,
				unresolved: n.reviewThreads.nodes.filter((t) => !t.isResolved).length
			});
		}
	}
	return [...byKey.values()];
}

export interface PrStatus {
	owner: string;
	repo: string;
	number: string;
	head: string;
	createdAt: string;
	// Any activity on it: commits, comments, reviews.
	updatedAt: string;
	author?: string;
	// Whether the reviewer wrote it, where their GitHub login doesn't tell.
	mine?: boolean;
	state: 'OPEN' | 'CLOSED' | 'MERGED';
	// Its review threads not yet resolved, of the first hundred.
	unresolved: number;
	// Its latest hundred commits, oldest first.
	commits: { sha: string; date: string; merge: boolean }[];
}

type Ref = { owner: string; repo: string; number: string };

// Where several PRs stand now: for the start page, to order by when each
// was raised and tell which have had new commits. One that can't be read
// is left out. A host's failing leaves out only its own, and marks the
// answer partial: they're unknown, not gone.
export async function fetchPrStatuses(prs: Ref[]): Promise<{ statuses: PrStatus[]; partial: boolean }> {
	const local = prs.filter((pr) => isLocal(pr.owner));
	const azure = prs.filter((pr) => isAzure(pr.owner));
	const remote = prs.filter((pr) => !isLocal(pr.owner) && !isAzure(pr.owner));
	let partial = false;
	const [locals, azures, remotes] = await Promise.all([
		Promise.all(local.map((pr) => localStatus(pr).catch(() => null))),
		azureStatuses(azure, () => (partial = true)),
		githubStatuses(remote).catch((err) => {
			if (remote.length === prs.length) throw err;
			partial = true;
			return [];
		})
	]);
	const key = (pr: Ref) => `${pr.owner}/${pr.repo}/${pr.number}`;
	const found = new Map([...locals, ...azures, ...remotes].flatMap((s) => (s ? [[key(s), s] as const] : [])));
	return { statuses: prs.flatMap((pr) => found.get(key(pr)) ?? []), partial };
}

// Azure DevOps PRs' statuses, read 4 at a time as each takes several requests.
async function azureStatuses(prs: Ref[], onFailed: () => void): Promise<(PrStatus | null)[]> {
	const waiting = [...prs];
	const statuses: (PrStatus | null)[] = [];
	const readWaiting = async () => {
		for (let pr = waiting.shift(); pr; pr = waiting.shift()) {
			try {
				statuses.push(await azureStatus(pr));
			} catch {
				onFailed();
			}
		}
	};
	await Promise.all(Array.from({ length: 4 }, readWaiting));
	return statuses;
}

// A local branch is open as long as it's reviewed; its dates are its commits'.
async function localStatus(pr: Ref): Promise<PrStatus> {
	const commits = await localCommits(pr.repo, pr.number);
	const head = await localHead(pr.repo, pr.number);
	const out = await localGit(localRepo(pr.repo), ['show', '--no-patch', '--no-show-signature', '--format=%aI', checkRef(head)]);
	const headDate = new Date(out.trim()).toISOString().replace('.000Z', 'Z');
	return {
		...pr,
		head,
		createdAt: commits[0]?.date ?? headDate,
		updatedAt: headDate,
		state: 'OPEN',
		unresolved: 0,
		commits: commits.slice(-100).map(({ sha, date, merge }) => ({ sha, date, merge }))
	};
}

async function githubStatuses(prs: Ref[]): Promise<PrStatus[]> {
	if (!prs.length) return [];
	const fields = prs
		.map(
			(pr, i) =>
				`p${i}: repository(owner: ${JSON.stringify(pr.owner)}, name: ${JSON.stringify(pr.repo)}) { pullRequest(number: ${Number(pr.number)}) { headRefOid createdAt updatedAt state author { login } commits(last: 100) { nodes { commit { oid authoredDate parents { totalCount } } } } reviewThreads(first: 100) { nodes { isResolved } } } }`
		)
		.join('\n');
	const stdout = await gh(['api', 'graphql', '-f', `query=query { ${fields} }`]).catch((err) => {
		// A PR that's gone or out of reach fails the whole query; its partial
		// data still comes back on stdout.
		if (err?.stdout) return err.stdout as string;
		throw err;
	});
	const data = (JSON.parse(stdout).data ?? {}) as Record<
		string,
		{
			pullRequest: {
				headRefOid: string;
				createdAt: string;
				updatedAt: string;
				state: PrStatus['state'];
				author: { login: string } | null;
				commits: { nodes: { commit: { oid: string; authoredDate: string; parents: { totalCount: number } } }[] };
				reviewThreads: { nodes: { isResolved: boolean }[] };
			} | null;
		} | null
	>;
	return prs.flatMap((pr, i) => {
		const found = data[`p${i}`]?.pullRequest;
		return found
			? [
					{
						...pr,
						head: found.headRefOid,
						createdAt: found.createdAt,
						updatedAt: found.updatedAt,
						author: found.author?.login,
						state: found.state,
						commits: found.commits.nodes.map(({ commit }) => ({ sha: commit.oid, date: commit.authoredDate, merge: commit.parents.totalCount > 1 })),
						unresolved: found.reviewThreads.nodes.filter((t) => !t.isResolved).length
					}
				]
			: [];
	});
}

// Files matching a search across a whole repository, from GitHub's code
// search - which covers the default branch only, so it's for finding where
// to look, not what the PR's head says. A local branch or an Azure DevOps
// PR is searched at its head, for any of the query's words.
export async function searchRepoCode(owner: string, repo: string, query: string, number?: string): Promise<string[]> {
	if (isLocal(owner)) {
		if (number === undefined) throw new Error('Searching a local branch needs its review.');
		const words = query.split(/\s+/).filter(Boolean);
		if (!words.length) return [];
		const head = await localHead(repo, number);
		const args = ['-c', 'core.quotePath=false', 'grep', '-l', '-I', '-i', '-F', ...words.flatMap((w) => ['-e', w]), checkRef(head), '--'];
		const out = await localGit(localRepo(repo), args).catch((err) => {
			if ((err as { code?: number }).code === 1) return '';
			throw err;
		});
		return out
			.split('\n')
			.filter(Boolean)
			.slice(0, 50)
			.map((line) => line.slice(head.length + 1));
	}
	if (isAzure(owner)) {
		if (number === undefined) throw new Error('Searching an Azure DevOps repo needs a PR.');
		return filesWithWords(owner, repo, number, query.split(/\s+/).filter(Boolean));
	}
	const stdout = await gh(['api', '-X', 'GET', 'search/code', '-f', `q=${query} repo:${owner}/${repo}`, '-f', 'per_page=50', '--jq', '.items[].path']);
	return stdout.split('\n').filter(Boolean);
}
