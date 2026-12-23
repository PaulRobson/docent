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

const held = persistent('azure.token', () => ({ token: null as Promise<{ value: string; expiresAt: number }> | null }));

export async function azureToken(): Promise<string> {
	const known = await held.token?.catch(() => null);
	if (known && known.expiresAt - Date.now() > 5 * 60_000) return known.value;
	const asked = run(`az account get-access-token --resource ${RESOURCE} --output json`, { timeout: TIMEOUT }).then(
		({ stdout }) => {
			const { accessToken, expires_on } = JSON.parse(stdout) as { accessToken: string; expires_on: number };
			return { value: accessToken, expiresAt: expires_on * 1000 };
		},
		() => {
			throw new Error("Couldn't sign in to Azure DevOps. Install the Azure CLI and run az login.");
		}
	);
	held.token = asked;
	asked.catch(() => {
		if (held.token === asked) held.token = null;
	});
	return (await asked).value;
}

// The account the Azure CLI is signed in with, or null.
export async function azureAccount(): Promise<{ installed: boolean; user?: string }> {
	try {
		const { stdout } = await run('az account show --output json', { timeout: 20_000 });
		return { installed: true, user: (JSON.parse(stdout) as { user?: { name?: string } }).user?.name };
	} catch {
		return {
			installed: await run('az version', { timeout: 20_000 }).then(
				() => true,
				() => false
			)
		};
	}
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
	const res = await fetch(`https://dev.azure.com/${org}/${path}?${params}`, {
		method,
		// Without a sign-in it accepts, Azure DevOps answers with its login page.
		redirect: 'manual',
		headers: { Authorization: `Bearer ${await azureToken()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		signal: AbortSignal.timeout(TIMEOUT)
	});
	if (res.status === 401 || res.status === 203 || (res.status >= 300 && res.status < 400)) {
		held.token = null;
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
