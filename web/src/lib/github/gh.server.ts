import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { persistent } from '../storage/persistent.server.js';
import type { AutoMerge } from '../types.js';
import { isLocal } from '../local/ref.js';
import { localMergeBase, localMeta } from '../local/localGit.server.js';
import { azureMergeBase, azurePull, azureViewer } from '../azure/pr.server.js';
import { isAzure } from '../azure/ref.js';

// GitHub through the gh CLI, signed in as the reviewer. Its answers - a big
// PR's files with their patches, say - can run well past Node's 1MB default
// for a command's output.

const run = promisify(execFile);

export async function gh(args: string[], { timeout }: { timeout?: number } = {}): Promise<string> {
	const { stdout } = await run('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(timeout ? { timeout } : {}) });
	return stdout;
}

export interface Pull {
	title: string;
	body: string | null;
	htmlUrl: string;
	author?: string;
	head: string;
	base: string;
	autoMerge: AutoMerge | null;
}

// A PR's own fields - its title, author, and the commits it starts and ends
// at - read once for everything that asks within a few seconds, as reading
// one round's files asks for both its ends. A local branch's has no author,
// address or auto-merge.
const pulls = persistent('gh.pulls', () => new Map<string, { at: number; pull: Promise<Pull> }>());

export function pull(owner: string, repo: string, number: string): Promise<Pull> {
	const key = `${owner}/${repo}#${number}`;
	const held = pulls.get(key);
	if (held && Date.now() - held.at < 5_000) return held.pull;
	const fields =
		'{title: .title, body: .body, htmlUrl: .html_url, author: .user.login, head: .head.sha, base: .base.sha, autoMerge: (.auto_merge | if . == null then null else {by: .enabled_by.login, method: .merge_method} end)}';
	const read = isLocal(owner)
		? localMeta(repo, number).then(({ title, body, head, base }): Pull => ({ title, body, htmlUrl: '', head, base, autoMerge: null }))
		: isAzure(owner)
			? azurePull({ owner, repo, number })
			: gh(['api', `repos/${owner}/${repo}/pulls/${number}`, '--jq', fields]).then((out) => JSON.parse(out) as Pull);
	pulls.set(key, { at: Date.now(), pull: read });
	read.catch(() => pulls.delete(key));
	return read;
}

// Where `head` left `base`: what a PR's diff is measured from.
export async function mergeBase(owner: string, repo: string, number: string, base: string, head: string): Promise<string> {
	if (isLocal(owner)) return localMergeBase(repo, number, base, head);
	if (isAzure(owner)) return azureMergeBase(owner, repo, base, head);
	return (await gh(['api', `repos/${owner}/${repo}/compare/${base}...${head}`, '--jq', '.merge_base_commit.sha'])).trim();
}

// Who's signed in, asked once; asked again if that failed.
const viewer = persistent('gh.viewer', () => ({ login: null as Promise<string> | null }));

export function viewerLogin(): Promise<string> {
	viewer.login ??= gh(['api', 'user', '--jq', '.login']).then((out) => out.trim());
	viewer.login.catch(() => (viewer.login = null));
	return viewer.login;
}

// The reviewer's name on the host a repo is on.
export const viewerOn = async (owner: string, repo: string): Promise<string> => (isAzure(owner) ? (await azureViewer(owner, repo)).displayName : viewerLogin());
