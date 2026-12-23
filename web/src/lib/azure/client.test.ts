import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A database of its own, as another test file's process may be writing the
// shared one.
vi.hoisted(() => {
	process.env.DOCENT_DATA_DIR = `${process.env.DOCENT_DATA_DIR}-azure-client`;
});

const az = vi.hoisted(() => vi.fn<(command: string) => Promise<{ stdout: string }>>());

vi.mock('node:child_process', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:child_process')>()),
	exec: Object.assign(() => {}, { [promisify.custom]: az })
}));

const HOUR = 3600_000;
const ref = { owner: '_azure.acme.Shop', repo: 'Web', number: '7' };

let client: typeof import('./client.server');
let pr: typeof import('./pr.server');
let user: string;
let issue: () => object;
let requests: { method: string; url: string; token: string }[];
let answer: (url: string, method: string) => Response;

const asked = (command: string) => az.mock.calls.filter(([c]) => c.startsWith(`az account ${command}`)).length;
const lasting = (ms: number) => ({ accessToken: `${user}-${asked('get-access-token')}`, expires_on: (Date.now() + ms) / 1000 });
const writes = () => requests.filter((r) => r.method !== 'GET');

beforeEach(async () => {
	const store = globalThis as unknown as Record<symbol, unknown>;
	for (const name of ['azure.token', 'azure.viewers']) delete store[Symbol.for(`docent.${name}`)];
	vi.resetModules();
	client = await import('./client.server');
	pr = await import('./pr.server');
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
	user = 'ann';
	issue = () => lasting(HOUR);
	az.mockReset().mockImplementation(async (command) => ({
		stdout: JSON.stringify(command.startsWith('az account show') ? { user: { name: user } } : issue())
	}));
	requests = [];
	answer = (url) => Response.json(url.includes('connectionData') ? { authenticatedUser: { id: user, providerDisplayName: user } } : { value: [] });
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		const method = init.method!;
		requests.push({ method, url, token: new Headers(init.headers).get('Authorization')!.replace('Bearer ', '') });
		return answer(url, method);
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const tokens = (n: number) => Promise.all(Array.from({ length: n }, () => client.azureToken()));

describe('the token', () => {
	it('is asked for once by everyone who needs it', async () => {
		expect(new Set(await tokens(10))).toEqual(new Set(['ann-1']));
		expect(asked('get-access-token')).toBe(1);
	});

	it("is replaced once when it's about to expire", async () => {
		await tokens(1);
		vi.advanceTimersByTime(HOUR - 4 * 60_000);
		expect(new Set(await tokens(10))).toEqual(new Set(['ann-2']));
		expect(asked('get-access-token')).toBe(2);
	});

	it("doesn't ask forever when each one is short-lived", async () => {
		issue = () => lasting(60_000);
		expect(await tokens(1)).toEqual(['ann-2']);
	});

	it('is kept until its local expiry when that is all the Azure CLI gives', async () => {
		const at = new Date(Date.now() + HOUR);
		const pad = (n: number) => String(n).padStart(2, '0');
		const expiresOn = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}.123456`;
		issue = () => ({ accessToken: 'old-cli', expiresOn });
		await tokens(1);
		vi.advanceTimersByTime(HOUR - 6 * 60_000);
		await tokens(1);
		expect(asked('get-access-token')).toBe(1);
		vi.advanceTimersByTime(2 * 60_000);
		await tokens(1);
		expect(asked('get-access-token')).toBe(2);
	});

	it("says what the Azure CLI said when it couldn't, and asks again next time", async () => {
		await client.azureAccount();
		az.mockRejectedValueOnce(Object.assign(new Error('Command failed'), { stderr: '\nERROR: AADSTS700082: expired.\n' }));
		await expect(client.azureToken()).rejects.toMatchObject({
			status: 401,
			message: expect.stringMatching(/run az login\..*said: ERROR: AADSTS700082: expired\.$/)
		});
		az.mockRejectedValueOnce(Object.assign(new Error('Command failed'), { killed: true, stderr: '' }));
		await expect(client.azureToken()).rejects.toMatchObject({ status: 401, message: expect.stringContaining('timed out') });
		expect(await tokens(1)).toEqual(['ann-3']);
	});
});

describe('another account', () => {
	it('replaces the token, and who is signed in', async () => {
		await client.azureAccount();
		expect((await pr.azureViewer(ref.owner, ref.repo)).displayName).toBe('ann');
		await pr.azureViewer(ref.owner, ref.repo);
		expect(requests).toHaveLength(1);
		user = 'bob';
		await client.azureAccount();
		expect((await pr.azureViewer(ref.owner, ref.repo)).displayName).toBe('bob');
		expect(requests.map((r) => r.token)).toEqual(['ann-1', 'bob-2']);
	});

	it.each([false, true])('refuses the writes sent together after it, then lets the next through (seen by the setup check: %s)', async (seen) => {
		await client.azureAccount();
		await pr.changeAzureThread(ref, '1', { resolved: true });
		requests = [];
		user = 'bob';
		if (seen) await client.azureAccount();
		else vi.advanceTimersByTime(60_000);
		const shown = asked('show');
		const refused = { status: 'rejected', reason: expect.objectContaining({ status: 409, message: expect.stringContaining('signed in as bob') }) };
		expect(
			await Promise.allSettled([
				pr.changeAzureThread(ref, '1', { resolved: true }),
				pr.changeAzureThread(ref, '2', { reply: 'Done' }),
				pr.postAzureReview(ref, { event: 'APPROVE', body: '', comments: [] })
			])
		).toEqual([refused, refused, refused]);
		expect(asked('show')).toBe(shown + (seen ? 0 : 1));
		expect(requests).toEqual([]);
		await pr.changeAzureThread(ref, '1', { resolved: true });
		expect(writes().map((r) => r.token)).toEqual(['bob-2']);
	});

	it('is noticed on the first write when Docent started signed out', async () => {
		az.mockRejectedValueOnce(new Error('Please run az login'));
		await client.azureAccount();
		for (let i = 0; i < 3; i++) await pr.azureViewer(ref.owner, ref.repo);
		expect(asked('show')).toBe(2);
		user = 'bob';
		await expect(pr.changeAzureThread(ref, '1', { resolved: true })).rejects.toThrow('signed in as bob');
		expect(writes()).toEqual([]);
	});

	it("stops a write when it can't be read, and is read again for the next", async () => {
		await pr.changeAzureThread(ref, '1', { resolved: true });
		requests = [];
		vi.advanceTimersByTime(60_000);
		az.mockRejectedValueOnce(Object.assign(new Error('Command failed'), { killed: true }));
		await expect(pr.changeAzureThread(ref, '1', { resolved: true })).rejects.toThrow('nothing was sent');
		expect(requests).toEqual([]);
		await pr.changeAzureThread(ref, '1', { resolved: true });
		expect(writes()).toHaveLength(1);
	});

	it('is looked for at most once a minute', async () => {
		for (let i = 0; i < 3; i++) await pr.changeAzureThread(ref, '1', { resolved: true });
		expect(asked('show')).toBe(1);
		vi.advanceTimersByTime(60_000);
		await pr.changeAzureThread(ref, '1', { resolved: true });
		expect(asked('show')).toBe(2);
	});
});

describe('a request', () => {
	const read = (number: number) => client.azureGit(ref.owner, ref.repo, `pullRequests/${number}`);

	it.each([401, 203, 302])("replaces a token Azure DevOps doesn't accept once, unless it was just issued (%i)", async (status) => {
		answer = () => new Response(null, { status });
		const rejected = () => Promise.allSettled([1, 2, 3].map(read));
		await rejected();
		await rejected();
		expect(asked('get-access-token')).toBe(1);
		vi.advanceTimersByTime(61_000);
		await rejected();
		await rejected();
		expect(asked('get-access-token')).toBe(2);
	});

	it.each([
		['5', 5_000],
		['300', 30_000],
		[undefined, 1_000]
	])('is read again once after a 429 with Retry-After %s', async (after, wait) => {
		answer = () => Response.json({}, { status: 429, headers: after ? { 'Retry-After': after } : {} });
		const reading = expect(read(7)).rejects.toMatchObject({ status: 429 });
		await vi.advanceTimersByTimeAsync(wait - 1);
		expect(requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await reading;
		expect(requests).toHaveLength(2);
	});

	it("isn't written again after a 429", async () => {
		answer = () => Response.json({}, { status: 429, headers: { 'Retry-After': '1' } });
		await expect(client.azureGit(ref.owner, ref.repo, 'pullRequests/7/threads', { method: 'POST', body: {} })).rejects.toMatchObject({ status: 429 });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(requests).toHaveLength(1);
	});
});
