import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { persistent } from '../storage/persistent.server.js';
import { azureRepo } from './ref.js';

// Azure DevOps through its REST API, signed in as the reviewer by the Azure
// CLI's own login.

// The Azure CLI is a batch file on Windows, which only a shell can run.
const run = promisify(exec);

// Azure DevOps' own id, the same for every organization.
const RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const TIMEOUT = 60_000;

const MINUTE = 60_000;

interface Token {
	value: string;
	issuedAt: number;
	expiresAt: number;
}

interface Held {
	token: Promise<Token> | null;
	// The account last seen signed in, and the one writes go out as.
	user?: string;
	writer?: string;
	checked?: { at: number; done: ReturnType<typeof azureAccount> };
}

const held = persistent('azure.token', (): Held => ({ token: null }));

async function requestToken(): Promise<Token> {
	// Read before the token, so a change of account from here on is noticed.
	if (!held.user) await azureAccount();
	try {
		const { stdout } = await run(`az account get-access-token --resource ${RESOURCE} --output json`, { timeout: TIMEOUT });
		// Azure CLIs before 2.54 give only `expiresOn`, in local time.
		const { accessToken, expires_on, expiresOn } = JSON.parse(stdout) as { accessToken: string; expires_on?: number; expiresOn: string };
		return { value: accessToken, issuedAt: Date.now(), expiresAt: expires_on ? expires_on * 1000 : Date.parse(expiresOn) };
	} catch (err) {
		const { killed, stderr } = err as { killed?: boolean; stderr?: string };
		const why = killed ? ' The Azure CLI timed out.' : stderr?.trim() ? ` The Azure CLI said: ${stderr.trim()}` : '';
		throw new AzureError(401, `Couldn't sign in to Azure DevOps. Install the Azure CLI and run az login.${why}`);
	}
}

function ask(): Promise<Token> {
	const asked = requestToken();
	asked.catch(() => {
		if (held.token === asked) held.token = null;
	});
	return asked;
}

// The token all requests share. Those that find it about to expire wait for
// the same replacement.
async function currentToken(): Promise<Token> {
	const holding = (held.token ??= ask());
	const token = await holding;
	if (token.expiresAt - Date.now() > 5 * MINUTE) return token;
	if (held.token === holding) held.token = ask();
	return (held.token ??= ask());
}

export const azureToken = async (): Promise<string> => (await currentToken()).value;

// Whether the Azure CLI is installed, and the account it's signed in with.
// Drops a token held for another account.
export async function azureAccount(): Promise<{ installed: boolean; user?: string }> {
	try {
		const { stdout } = await run('az account show --output json', { timeout: 20_000 });
		const user = (JSON.parse(stdout) as { user?: { name?: string } }).user?.name;
		if (user) {
			if (held.user && held.user !== user) held.token = null;
			held.user = user;
			held.writer ??= user;
		}
		return { installed: true, user };
	} catch {
		return {
			installed: await run('az version', { timeout: 20_000 }).then(
				() => true,
				() => false
			)
		};
	}
}

// Refuses a write when the Azure CLI has changed account, as the page still
// shows the one before, or when its account can't be read. `writer` is read
// before the wait, so writes sent together are all refused.
export async function confirmAccount(): Promise<void> {
	const { writer } = held;
	if (!held.checked || Date.now() - held.checked.at >= MINUTE) held.checked = { at: Date.now(), done: azureAccount() };
	const { checked } = held;
	if (!(await checked.done).user) {
		if (held.checked === checked) held.checked = undefined;
		throw new AzureError(401, "Couldn't read which account the Azure CLI is signed in with, so nothing was sent. Run az login, then try again.");
	}
	if (!writer || held.user === writer) return;
	held.writer = held.user;
	throw new AzureError(409, `The Azure CLI is now signed in as ${held.user}, so nothing was sent. Reload the page to go on as that account.`);
}

export class AzureError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
	}
}

export interface AzureRequest {
	method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	query?: Record<string, string | number>;
	body?: unknown;
}

async function send(org: string, path: string, { method = 'GET', query = {}, body }: AzureRequest = {}): Promise<Response> {
	const params = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
	if (!params.has('api-version')) params.set('api-version', '7.1');
	const token = await currentToken();
	const request = () =>
		fetch(`https://dev.azure.com/${org}/${path}?${params}`, {
			method,
			// Without a sign-in it accepts, Azure DevOps answers with its login page.
			redirect: 'manual',
			headers: { Authorization: `Bearer ${token.value}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: AbortSignal.timeout(TIMEOUT)
		});
	let res = await request();
	if (res.status === 429 && method === 'GET') {
		const seconds = Math.min(Number(res.headers.get('retry-after')) || 1, 30);
		await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
		res = await request();
	}
	if (res.status === 401 || res.status === 203 || (res.status >= 300 && res.status < 400)) {
		// Makes the next call replace the token. One just issued is kept, as the
		// Azure CLI would only give the same one again.
		if (Date.now() - token.issuedAt > MINUTE) token.expiresAt = 0;
		throw new AzureError(401, `Azure DevOps didn't accept your Azure CLI sign-in for ${org}. Run az login with an account that can open it.`);
	}
	if (!res.ok) {
		const { message } = (await res.json().catch(() => ({}))) as { message?: string };
		throw new AzureError(res.status, message ?? `Azure DevOps answered ${res.status}.`);
	}
	return res;
}

export async function azureOrg<T>(org: string, path: string, request?: AzureRequest): Promise<T> {
	return (await send(org, path, request)).json() as Promise<T>;
}

function gitPath(owner: string, repo: string, path: string): [string, string] {
	const names = azureRepo(owner, repo);
	return [names.org, `${encodeURIComponent(names.project)}/_apis/git/repositories/${encodeURIComponent(names.repo)}/${path}`];
}

// A call about one repo, `path` being what follows the repo in its address.
export async function azureGit<T>(owner: string, repo: string, path: string, request?: AzureRequest): Promise<T> {
	const res = await send(...gitPath(owner, repo, path), request);
	const text = await res.text();
	return (text ? JSON.parse(text) : undefined) as T;
}

export async function azureText(owner: string, repo: string, path: string, query: AzureRequest['query']): Promise<string> {
	return (await send(...gitPath(owner, repo, path), { query })).text();
}

// Every page of a list that gives the place to go on from in a header.
export async function azureList<T>(owner: string, repo: string, path: string, query: AzureRequest['query'] = {}): Promise<T[]> {
	const all: T[] = [];
	let next: string | null = null;
	do {
		const res = await send(...gitPath(owner, repo, path), { query: { ...query, ...(next ? { continuationToken: next } : {}) } });
		all.push(...((await res.json()) as { value: T[] }).value);
		next = res.headers.get('x-ms-continuationtoken');
	} while (next);
	return all;
}
