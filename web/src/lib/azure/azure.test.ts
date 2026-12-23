import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchPrStatuses, withoutReviews } from '../github/github.server';
import {
	azureComments,
	azureConversation,
	azurePostedSince,
	azurePull,
	azureReviews,
	azureStatus,
	postAzureReview,
	threadToPost,
	type RawThread
} from './pr.server';
import { azureName, azurePrUrl, isAzure, parseAzureUrl } from './ref';

// A database of its own, as another test file's process may be writing the
// shared one.
vi.hoisted(() => {
	process.env.DOCENT_DATA_DIR = `${process.env.DOCENT_DATA_DIR}-azure`;
});

vi.mock('node:child_process', async (importOriginal) => {
	const az = async (command: string) => ({
		stdout: JSON.stringify(
			command.startsWith('az account show') ? { user: { name: 'bob@acme.test' } } : { accessToken: 'token', expires_on: Date.now() / 1000 + 3600 }
		)
	});
	return { ...(await importOriginal<typeof import('node:child_process')>()), exec: Object.assign(() => {}, { [promisify.custom]: az }) };
});

const ref = { owner: '_azure.acme.Shop', repo: 'Web', number: '7' };

describe('an Azure DevOps link', () => {
	it('is read on either host, with or without its project', () => {
		expect(parseAzureUrl('https://dev.azure.com/acme/Shop/_git/Web/pullrequest/7')).toEqual(ref);
		expect(parseAzureUrl(' dev.azure.com/acme/Shop/_git/Web/pullrequest/7?_a=files ')).toEqual(ref);
		expect(parseAzureUrl('https://acme.visualstudio.com/DefaultCollection/Shop/_git/Web/pullrequest/7')).toEqual(ref);
		expect(parseAzureUrl('https://dev.azure.com/acme/_git/Shop/pullrequest/7')).toEqual({ ...ref, repo: 'Shop' });
	});

	it('keeps names a ref could not hold', () => {
		const url = 'https://dev.azure.com/acme/My%20Caf%C3%A9_1/_git/web.app_v2/pullrequest/7';
		const odd = parseAzureUrl(url)!;
		expect(odd.owner).toMatch(/^[\w.-]+$/);
		expect(odd.repo).toMatch(/^[\w.-]+$/);
		expect(isAzure(odd.owner)).toBe(true);
		expect(azureName(odd.owner, odd.repo)).toBe('acme/My Café_1/web.app_v2');
		expect(azurePrUrl(odd)).toBe(url);
	});

	it('is refused elsewhere, or when it names no PR', () => {
		for (const url of [
			'https://dev.azure.com.evil.com/acme/Shop/_git/Web/pullrequest/7',
			'https://dev.azure.com/acme/Shop/_git/Web',
			'https://dev.azure.com/acme/Shop/_git/Web/pullrequest/7x',
			'https://github.com/acme/web/pull/7',
			'acme/web#7',
			'_azure.acme.Shop/Web#7'
		])
			expect(parseAzureUrl(url)).toBeNull();
	});
});

const ann = { id: 'a-1', displayName: 'Ann' };
const bob = { id: 'b-2', displayName: 'Bob' };
const at = (line: number) => ({ line, offset: 1 });
const said = (id: number, author: object, content: string, day: number) => ({
	id,
	author,
	content,
	commentType: 'text',
	publishedDate: `2026-01-0${day}T00:00:00Z`
});
const thread = (id: number, comments: object[], more: object = {}) => ({
	id,
	status: 'active',
	publishedDate: '2026-01-02T00:00:00Z',
	lastUpdatedDate: '2026-01-02T00:00:00Z',
	comments,
	...more
});
const on = (first: number, second: number, more: object = {}) => ({
	pullRequestThreadContext: { iterationContext: { firstComparingIteration: first, secondComparingIteration: second }, ...more }
});
const lines = (from: number, to: number) => ({ threadContext: { filePath: '/src/app.ts', rightFileStart: at(from), rightFileEnd: at(to) } });

let calls: { method: string; path: string; body?: any }[];
let threads: object[];
// Whether a request is refused, or the status it's refused with.
let refuse: (method: string, path: string, nth: number) => boolean | number;
let commits: string[];
let pullFields: object;
let bobsVote: number;

beforeEach(() => {
	calls = [];
	threads = [];
	commits = [];
	pullFields = {};
	bobsVote = -5;
	refuse = () => false;
	let id = 100;
	vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
		const url = new URL(input);
		const method = init.method ?? 'GET';
		const path = url.pathname.replace('/acme/Shop/_apis/git/repositories/Web/', '');
		calls.push({ method, path, ...(init.body ? { body: JSON.parse(init.body as string) } : {}) });
		const nth = calls.filter((c) => c.method === method && c.path === path).length;
		const refused = refuse(method, path, nth);
		if (refused) return Response.json({ message: 'TF400000: Refused.' }, { status: refused === true ? 403 : refused });
		if (path.startsWith('pullRequests/404')) return Response.json({ message: 'Not found' }, { status: 404 });
		if (method === 'POST') {
			threads.push({ ...JSON.parse(init.body as string), id });
			return Response.json({ id: id++ });
		}
		if (method === 'DELETE') return new Response('');
		if (method === 'PUT') {
			bobsVote = JSON.parse(init.body as string).vote;
			return Response.json({});
		}
		if (path.endsWith('connectionData')) return Response.json({ authenticatedUser: { id: 'b-2', providerDisplayName: 'Bob' } });
		if (path.endsWith('/threads')) return Response.json({ value: threads });
		if (path.endsWith('/commits'))
			return Response.json({ value: commits.map((commitId) => ({ commitId, author: { date: '2026-01-01T00:00:00Z' }, comment: 'A commit' })) });
		if (path.startsWith('commits/')) return Response.json({ parents: ['before', 'merged'] });
		if (path.endsWith('/changes')) return Response.json({ changeEntries: [{ changeTrackingId: 5, item: { path: '/src/app.ts' } }] });
		if (path.endsWith('/iterations'))
			return Response.json({
				value: [1, 2].map((n) => ({
					id: n,
					createdDate: `2026-01-0${n}T00:00:00Z`,
					sourceRefCommit: { commitId: `head${n}` },
					targetRefCommit: { commitId: 'base' }
				}))
			});
		return Response.json({
			title: 'A PR',
			status: 'active',
			creationDate: '2026-01-01T00:00:00Z',
			createdBy: ann,
			reviewers: [
				{ ...bob, vote: bobsVote },
				{ id: 'team', displayName: 'Team', vote: 10, isContainer: true }
			],
			...pullFields
		});
	});
});

describe('what people said', () => {
	beforeEach(() => {
		threads = [
			thread(1, [said(1, bob, 'On the latest', 2), said(2, ann, 'Done', 3)], { ...lines(3, 5), ...on(2, 2), status: 'fixed' }),
			thread(2, [said(1, ann, 'Followed', 1)], {
				...lines(9, 9),
				...on(1, 1, { trackingCriteria: { firstComparingIteration: 2, secondComparingIteration: 2, origRightFileStart: at(4), origRightFileEnd: at(4) } })
			}),
			thread(3, [said(1, ann, 'Changed since', 1)], { ...lines(6, 7), ...on(1, 1) }),
			thread(4, [said(1, ann, 'Whole file', 1)], { threadContext: { filePath: '/src/app.ts' }, ...on(1, 1) }),
			thread(5, [said(1, bob, 'Overall', 2)]),
			thread(6, [{ ...said(1, bob, 'Bob voted -5', 4), commentType: 'system' }], {
				publishedDate: '2026-01-04T00:00:00Z',
				properties: { CodeReviewThreadType: { $value: 'VoteUpdate' } }
			}),
			thread(7, [{ ...said(1, ann, 'Gone', 1), isDeleted: true }], lines(1, 1)),
			thread(8, [said(1, ann, 'Not tracked', 1)], {
				...lines(2, 2),
				...on(1, 1, { trackingCriteria: { firstComparingIteration: 0, secondComparingIteration: 0 } })
			})
		];
	});

	it('places threads on the latest lines, and marks the ones whose lines changed', async () => {
		const { threads: found, general } = await azureComments(ref);
		const byId = Object.fromEntries(found.map((t) => [t.id, t]));
		expect(Object.keys(byId)).toEqual(['t1', 't2', 't3', 't4', 't8']);
		expect(byId.t1).toMatchObject({ path: 'src/app.ts', start: { side: 'new', line: 3 }, end: { side: 'new', line: 5 }, resolved: true, commit: 'head2' });
		expect(byId.t1.entries.map((e) => e.author)).toEqual(['Bob', 'Ann']);
		expect(byId.t2).toMatchObject({ start: { line: 9 }, originalLine: 4, commit: 'head1', outdated: false, resolved: false });
		expect(byId.t3).toMatchObject({ outdated: true, originalStartLine: 6, originalLine: 7 });
		expect(byId.t3.start).toBeUndefined();
		expect(byId.t4).toMatchObject({ outdated: false });
		expect(byId.t8).toMatchObject({ outdated: true, originalLine: 2 });
		expect(byId.t8.start).toBeUndefined();
		expect(general.map((g) => g.body)).toEqual(['Overall']);
	});

	it("counts a person's votes and threads as their review, which can be left out", async () => {
		const { reviews } = await azureComments(ref);
		expect(reviews).toEqual([
			{ id: 'ra-1', author: 'Ann', state: 'COMMENTED', createdAt: '2026-01-01T00:00:00Z', comments: 5 },
			{ id: 'rb-2', author: 'Bob', state: 'CHANGES_REQUESTED', createdAt: '2026-01-04T00:00:00Z', comments: 1 }
		]);
		const left = withoutReviews(await azureConversation(ref), ['rb-2']);
		expect(left.reviews).toEqual([]);
		expect(left.comments).toEqual([]);
		expect(left.threads.map((t) => t.entries[0].body)).toEqual(['Followed', 'Changed since', 'Whole file', 'Not tracked']);
	});

	it.each([
		[
			'the identity it names',
			{ CodeReviewVotedByIdentity: { $value: '1' }, CodeReviewVotedByTfId: { $value: 'other' } },
			{ 1: { id: 'AB-12', displayName: 'Bob' } }
		],
		['the id it gives', { CodeReviewVotedByTfId: { $value: 'AB12' } }, undefined]
	])('dates a vote by %s', (_, properties, identities) => {
		const vote = thread(1, [{ ...said(1, ann, 'Bob voted 10', 4), commentType: 'system' }], {
			publishedDate: '2026-01-04T00:00:00Z',
			properties: { CodeReviewThreadType: { $value: 'VoteUpdate' }, ...properties },
			identities
		}) as unknown as RawThread;
		const raw = { creationDate: '2026-01-01T00:00:00Z', reviewers: [{ id: 'ab-12', displayName: 'Bob', vote: 10 }] };
		expect(azureReviews(raw, [vote])).toMatchObject([{ author: 'Bob', state: 'APPROVED', createdAt: '2026-01-04T00:00:00Z' }]);
	});
});

describe('posting a review', () => {
	const comment = { path: 'src/app.ts', body: 'Fix this', line: 5, side: 'RIGHT' as const, start_line: 3, start_side: 'RIGHT' as const };
	const payload = { event: 'REQUEST_CHANGES' as const, body: 'Overall', comments: [comment] };
	const writes = () => calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);

	it('posts a thread per comment, one for the body, then the vote', async () => {
		const since = Date.now();
		expect(await postAzureReview(ref, payload)).toEqual({ url: 'https://dev.azure.com/acme/Shop/_git/Web/pullrequest/7' });
		expect(writes()).toEqual(['POST pullRequests/7/threads', 'POST pullRequests/7/threads', 'PUT pullRequests/7/reviewers/b-2']);
		const [first, body, vote] = calls.filter((c) => c.body).map((c) => c.body);
		expect(first).toMatchObject({
			comments: [{ content: 'Fix this' }],
			threadContext: { filePath: '/src/app.ts', rightFileStart: { line: 3 }, rightFileEnd: { line: 5 } },
			pullRequestThreadContext: { changeTrackingId: 5, iterationContext: { firstComparingIteration: 2, secondComparingIteration: 2 } }
		});
		expect(body.threadContext).toBeUndefined();
		expect(vote.vote).toBe(-5);
		expect(azurePostedSince(ref, since)).toContain('/pullrequest/7');
	});

	it('leaves the vote alone for a comment', async () => {
		await postAzureReview(ref, { ...payload, event: 'COMMENT' });
		expect(writes().some((w) => w.startsWith('PUT'))).toBe(false);
	});

	it('deletes what it posted when the rest is refused', async () => {
		const other = { ...ref, number: '8' };
		refuse = (method) => method === 'PUT';
		await expect(postAzureReview(other, payload)).rejects.toThrow('TF400000: Refused.');
		expect(writes().slice(-2)).toEqual(['DELETE pullRequests/8/threads/100/comments/1', 'DELETE pullRequests/8/threads/101/comments/1']);
		expect(azurePostedSince(other, 0)).toBeNull();
	});

	it("says so when it can't delete them", async () => {
		refuse = (method, path, nth) => method === 'DELETE' || (method === 'POST' && nth === 2);
		await expect(postAzureReview(ref, payload)).rejects.toThrow(/1 of its comments had already been posted/);
	});

	it('puts a selection across both sides on its last line', () => {
		expect(threadToPost({ ...comment, start_side: 'LEFT' }, 2, undefined)).toMatchObject({
			threadContext: { rightFileStart: { line: 5 }, rightFileEnd: { line: 5 } }
		});
		expect(threadToPost({ path: 'a', body: 'b', line: 2, side: 'LEFT' }, 2, undefined)).toMatchObject({ threadContext: { leftFileStart: { line: 2 } } });
	});
});

describe('a review whose answer was lost', () => {
	const comment = (body: string) => ({ path: 'src/app.ts', body, line: 5, side: 'RIGHT' as const });
	const payload = { event: 'APPROVE' as const, body: 'Overall', comments: [comment('One'), comment('Two')] };
	const wrote = (method: string) => calls.filter((c) => c.method === method);
	const said = (from = 0) =>
		wrote('POST')
			.slice(from)
			.map((c) => c.body.comments[0].content);
	const attempts = () => [...new Set(wrote('POST').map((c) => c.body.properties['Docent.Post'].$value.split(':')[0]))];
	const reading = (method: string, path: string) => method === 'GET' && path.endsWith('/threads');

	let number = 1000;
	let pr: typeof ref;
	// The write whose answer is lost, how, and whether it arrives.
	let lose: { method: string; nth: number; lands: boolean; answer?: () => Response } | null;
	let late: object[];

	beforeEach(() => {
		pr = { ...ref, number: String(number++) };
		late = [];
		lose = null;
		const answer = fetch;
		vi.stubGlobal('setTimeout', (done: () => void) => setImmediate(done));
		vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
			const vote = bobsVote;
			const res = await answer(input, init);
			if (!lose || init.method !== lose.method || wrote(lose.method).length !== lose.nth) return res;
			if (!lose.lands && lose.method === 'POST') late.push(threads.pop()!);
			if (!lose.lands) bobsVote = vote;
			if (lose.answer) return lose.answer();
			throw new TypeError('fetch failed');
		});
	});

	afterEach(() => vi.unstubAllGlobals());

	it.each([
		['a dropped connection', undefined],
		['a 503', () => Response.json({}, { status: 503 })],
		['an unreadable answer', () => new Response('<html>')],
		['an empty answer', () => new Response('')]
	])('is posted once when a thread landed (%s)', async (_, answer) => {
		lose = { method: 'POST', nth: 2, lands: true, answer };
		await postAzureReview(pr, payload);
		expect(said()).toEqual(['One', 'Two', 'Overall']);
		expect(wrote('PUT')).toHaveLength(1);
		expect(wrote('DELETE')).toEqual([]);
		expect(wrote('POST')[0].body.properties['Docent.Post']).toEqual({ $type: 'System.String', $value: expect.stringMatching(/^[\w-]+:0$/) });
		expect(azurePostedSince(pr, 0)).not.toBeNull();
	});

	it('is posted once when the vote landed', async () => {
		lose = { method: 'PUT', nth: 1, lands: true };
		await postAzureReview(pr, payload);
		expect(wrote('PUT')).toHaveLength(1);
		expect(wrote('DELETE')).toEqual([]);
	});

	it.each([
		['POST', 2, false, '1 of its 3 comments is posted. The next one may still appear.'],
		['POST', 2, true, '1 of its 3 comments is posted. The next one may still appear.'],
		['PUT', 1, false, '3 of its 3 comments are posted. Your vote may still appear.'],
		['PUT', 1, true, '3 of its 3 comments are posted. Your vote may still appear.']
	])("stays, and says so, when the lost %s %i isn't found (reads refused: %s)", async (method, nth, refused, message) => {
		lose = { method, nth, lands: false };
		if (refused) refuse = (m, path) => reading(m, path) || (method === 'PUT' && m === 'GET' && path === `pullRequests/${pr.number}`);
		await expect(postAzureReview(pr, payload)).rejects.toThrow(message);
		const from = calls.findLastIndex((c) => c.method === method);
		expect(calls.slice(from + 1).map((c) => c.method)).toEqual(['GET', 'GET', 'GET']);
		expect(wrote('DELETE')).toEqual([]);
		expect(azurePostedSince(pr, 0)).toBeNull();
	});

	it("leaves the count out when there's only a vote", async () => {
		lose = { method: 'PUT', nth: 1, lands: false };
		await expect(postAzureReview(pr, { event: 'APPROVE', body: '', comments: [] })).rejects.toThrow("didn't confirm the review. Your vote may still appear.");
	});

	it.each([
		['never landed', false, ['Two', 'Overall']],
		['landed late', true, ['Overall']]
	])('is carried on by posting it again when the thread %s', async (_, landed, rest) => {
		lose = { method: 'POST', nth: 2, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		if (landed) threads.push(...late);
		await postAzureReview(pr, payload);
		expect(said(2)).toEqual(rest);
		expect(attempts()).toHaveLength(1);
		expect(wrote('PUT')).toHaveLength(1);
		expect(wrote('DELETE')).toEqual([]);
		await postAzureReview(pr, payload);
		expect(attempts()).toHaveLength(2);
	});

	it("isn't voted on again when the vote landed late", async () => {
		lose = { method: 'PUT', nth: 1, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		bobsVote = 10;
		refuse = (method) => method === 'PUT';
		await postAzureReview(pr, payload);
		expect(said()).toHaveLength(3);
		expect(wrote('PUT')).toHaveLength(1);
	});

	it.each([401, 403, 429, 500])("keeps a review whose vote may have landed when that can't be read (%i)", async (status) => {
		lose = { method: 'PUT', nth: 1, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		bobsVote = 10;
		refuse = (method, path) => method === 'PUT' || (path === `pullRequests/${pr.number}` && status);
		await expect(postAzureReview(pr, payload)).rejects.toThrow('Your vote may still appear.');
		expect(wrote('PUT')).toHaveLength(1);
		expect(wrote('DELETE')).toEqual([]);
		refuse = () => false;
		await postAzureReview(pr, payload);
		expect(said()).toHaveLength(3);
	});

	it('is posted when its vote lands just before another is refused', async () => {
		lose = { method: 'PUT', nth: 1, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		refuse = (method) => {
			if (method === 'PUT') bobsVote = 10;
			return method === 'PUT';
		};
		await postAzureReview(pr, payload);
		expect(wrote('PUT')).toHaveLength(2);
		expect(wrote('DELETE')).toEqual([]);
		expect(azurePostedSince(pr, 0)).not.toBeNull();
	});

	it('keeps its comments however often it is refused, once its vote may land', async () => {
		lose = { method: 'PUT', nth: 1, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		refuse = (method) => method === 'PUT';
		for (let i = 0; i < 2; i++) await expect(postAzureReview(pr, payload)).rejects.toThrow(/^TF400000: Refused\. Its comments are still on the PR\./);
		expect(wrote('DELETE')).toEqual([]);
		refuse = () => false;
		await postAzureReview(pr, payload);
		expect(said()).toHaveLength(3);
	});

	it.each([
		['POST', 408],
		['POST', 429],
		['PUT', 408],
		['PUT', 429]
	])('is carried on when a %s is put off with a %i', async (method, status) => {
		refuse = (m, _, nth) => m === method && nth === (method === 'POST' ? 2 : 1) && status;
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		expect(wrote('DELETE')).toEqual([]);
		await postAzureReview(pr, payload);
		expect(threads.map((t) => (t as RawThread).comments[0].content)).toEqual(['One', 'Two', 'Overall']);
		expect(attempts()).toHaveLength(1);
	});

	it("doesn't repeat the comments it couldn't delete", async () => {
		refuse = (method, path) => method === 'PUT' || (method === 'DELETE' && !path.includes('/100/'));
		await expect(postAzureReview(pr, payload)).rejects.toThrow(/^TF400000: Refused\. 2 of its comments .*couldn't be deleted/);
		Object.assign((threads[0] as RawThread).comments[0], { isDeleted: true });
		refuse = () => false;
		await postAzureReview(pr, payload);
		expect(said(3)).toEqual(['One']);
		expect(attempts()).toHaveLength(1);
	});

	it('posts a thread again that was deleted since', async () => {
		lose = { method: 'PUT', nth: 1, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		Object.assign((threads[0] as RawThread).comments[0], { isDeleted: true });
		Object.assign(threads[1], { isDeleted: true });
		await postAzureReview(pr, payload);
		expect(said(3)).toEqual(['One', 'Two']);
	});

	it('is posted afresh when it has changed', async () => {
		lose = { method: 'POST', nth: 2, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		await postAzureReview(pr, { ...payload, body: 'Changed' });
		expect(said(2)).toEqual(['One', 'Two', 'Changed']);
		expect(attempts()).toHaveLength(2);
	});

	it('is deleted in full when the rest is refused, with what landed late', async () => {
		lose = { method: 'POST', nth: 2, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		refuse = (method, _, nth) => {
			if (method !== 'POST' || nth !== 4) return false;
			threads.push(...late);
			return true;
		};
		await expect(postAzureReview(pr, payload)).rejects.toThrow('TF400000: Refused.');
		expect(wrote('DELETE').map((c) => c.path.split('/')[3])).toEqual(['100', '102', '101']);
		refuse = () => false;
		threads = [];
		await postAzureReview(pr, payload);
		expect(attempts()).toHaveLength(2);
	});

	it("is still carried on after its threads couldn't be read", async () => {
		lose = { method: 'POST', nth: 2, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		refuse = reading;
		await expect(postAzureReview(pr, payload)).rejects.toThrow('TF400000: Refused.');
		refuse = () => false;
		await postAzureReview(pr, payload);
		expect(said(2)).toEqual(['Two', 'Overall']);
		expect(attempts()).toHaveLength(1);
		expect(wrote('DELETE')).toEqual([]);
	});

	it("isn't shared by two posts at once", async () => {
		await Promise.all([postAzureReview(pr, payload), postAzureReview(pr, payload)]);
		expect(attempts()).toHaveLength(2);
		calls = [];
		lose = { method: 'POST', nth: 1, lands: false };
		await expect(postAzureReview(pr, payload)).rejects.toThrow('carries on');
		await Promise.all([postAzureReview(pr, payload), postAzureReview(pr, payload)]);
		expect(attempts()).toHaveLength(2);
	});
});

describe('a PR from a fork', () => {
	it("isn't opened, though where it stands can still be read", async () => {
		pullFields = { forkSource: { name: 'refs/heads/topic' } };
		await expect(azurePull(ref)).rejects.toThrow("doesn't support Azure DevOps PRs from forks");
		expect(await azureStatus(ref)).toMatchObject({ state: 'OPEN', head: 'head2' });
	});
});

describe('where PRs stand', () => {
	it("asks for a commit's parents once, even after a restart", async () => {
		const sha = `sha-${Date.now()}`;
		commits = [sha];
		const merges = [{ sha, date: '2026-01-01T00:00:00Z', merge: true }];
		expect((await azureStatus(ref))!.commits).toEqual(merges);
		const store = globalThis as unknown as Record<symbol, unknown>;
		for (const key of Object.getOwnPropertySymbols(store)) if (key.description?.startsWith('docent.')) delete store[key];
		vi.resetModules();
		const restarted = await import('./pr.server');
		expect((await restarted.azureStatus(ref))!.commits).toEqual(merges);
		expect(calls.filter((c) => c.path === `commits/${sha}`)).toHaveLength(1);
	});

	it('reads at most 4 at a time, and the rest when one fails', async () => {
		const answer = fetch;
		const open = new Map<string, number>();
		let most = 0;
		vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
			const number = /pullRequests\/(\d+)/.exec(input)?.[1];
			if (!number) return answer(input, init);
			open.set(number, (open.get(number) ?? 0) + 1);
			most = Math.max(most, open.size);
			await new Promise((resolve) => setImmediate(resolve));
			const left = open.get(number)! - 1;
			if (left) open.set(number, left);
			else open.delete(number);
			return answer(input, init);
		});
		const prs = Array.from({ length: 10 }, (_, i) => ({ ...ref, number: String(20 + i) }));
		const numbers = prs.map((p) => p.number);
		const all = await fetchPrStatuses(prs);
		expect(most).toBe(4);
		expect(all.partial).toBe(false);
		expect(all.statuses.map((s) => s.number)).toEqual(numbers);
		refuse = (_, path) => path.startsWith('pullRequests/22');
		const rest = await fetchPrStatuses(prs);
		expect(rest.partial).toBe(true);
		expect(rest.statuses.map((s) => s.number)).toEqual(numbers.filter((n) => n !== '22'));
	});

	it("leaves out a PR that's gone, and marks the answer partial when one can't be read", async () => {
		expect(await fetchPrStatuses([{ ...ref, number: '404' }])).toEqual({ statuses: [], partial: false });
		refuse = () => true;
		expect(await fetchPrStatuses([ref])).toEqual({ statuses: [], partial: true });
	});
});
