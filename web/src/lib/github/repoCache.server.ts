import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../storage/dataDir.server.js';
import { promisify } from 'node:util';
import { persistent } from '../storage/persistent.server.js';
import type { PrFile } from './github.server.js';
import { filesInDiff } from './diffFiles.js';
import { azureToken } from '../azure/client.server.js';
import { azureRepoUrl, isAzure } from '../azure/ref.js';
import { pull } from './gh.server.js';
import { DEFAULT_HOST, githubHost } from './host.server.js';
import { gitFailure } from './gitError.js';
import { isLocal } from '../local/ref.js';
import { localRepo } from '../local/localRepos.server.js';
import { checkRef, diffFiles, localGit, localHead } from '../local/localGit.server.js';

const execFileAsync = promisify(execFile);

// The code a PR sits in, for models checking what the diff alone can't show.
// Each repo is a bare clone in the data folder's repos, holding only the PR heads
// asked for, each without history and without file contents: a file's
// contents are fetched the first time it's read or searched, and kept. So a
// huge repo costs its tree listing plus what's actually been looked at, and
// nothing is ever checked out - reads come straight from git's objects.

const root = dataDir('repos');

// Caps on what one read can return, or one search can fetch.
const MAX_LIST = 2000;
const MAX_FILE_BYTES = 400_000;
const MAX_SEARCH_FILES = 4000;
const MAX_WHOLE_REPO_FILES = 20_000;
const MAX_SEARCH_LINES = 200;

const GIT_TIMEOUT = 120_000;

const github = persistent('repo-cache.github', () => ({ token: null as Promise<string> | null }));

// The host's token, passed in the environment so it's never on a command line
// or written into the clone's config.
async function env(owner: string): Promise<NodeJS.ProcessEnv> {
	if (isAzure(owner)) return withHeader('https://dev.azure.com/', `Bearer ${await azureToken()}`);
	github.token ??= execFileAsync('gh', ['auth', 'token']).then(({ stdout }) => stdout.trim());
	// A failed lookup isn't held: signing in again needs no restart.
	github.token.catch(() => (github.token = null));
	const auth = Buffer.from(`x-access-token:${await github.token}`).toString('base64');
	return withHeader(`https://${githubHost()}/`, `Basic ${auth}`);
}

const withHeader = (url: string, authorization: string): NodeJS.ProcessEnv => ({
	...process.env,
	GIT_TERMINAL_PROMPT: '0',
	GIT_CONFIG_COUNT: '1',
	GIT_CONFIG_KEY_0: `http.${url}.extraheader`,
	GIT_CONFIG_VALUE_0: `Authorization: ${authorization}`
});

async function git(owner: string, dir: string, args: string[], extraEnv: Record<string, string> = {}): Promise<string> {
	const { stdout } = await execFileAsync('git', args, {
		cwd: dir,
		env: { ...(await env(owner)), ...extraEnv },
		maxBuffer: 64 * 1024 * 1024,
		timeout: GIT_TIMEOUT
	});
	return stdout;
}

// One git operation at a time per repo, so fetches and reads can't trip
// over each other.
const queues = persistent('repo-cache.queues', () => new Map<string, Promise<unknown>>());

// A github.com repo's clone sits at repos/<owner>/<repo>.git, as it always
// has; another host's under a folder of that host's own, so the same
// owner/repo on two hosts never shares one. Owners can't have dots in their
// names, so a host's folder can't be taken for an owner's. An Azure DevOps
// owner names its host itself.
function repoDir(owner: string, repo: string): string {
	if (isAzure(owner)) return join(root, owner, `${repo}.git`);
	const host = githubHost();
	return host === DEFAULT_HOST ? join(root, owner, `${repo}.git`) : join(root, host, owner, `${repo}.git`);
}

type Git = (args: string[]) => Promise<string>;

// A local branch's repo is read where it is, with nothing to fetch, so
// its reads aren't queued. The commits named for it are checked first, as
// git runs in the user's own repo.
function inRepo<T>(owner: string, repo: string, work: (dir: string, run: Git) => Promise<T>, refs: string[] = []): Promise<T> {
	if (isLocal(owner))
		return Promise.resolve().then(() => {
			refs.forEach(checkRef);
			const dir = localRepo(repo);
			return work(dir, (args) => localGit(dir, args));
		});
	const dir = repoDir(owner, repo);
	const run = (queues.get(dir) ?? Promise.resolve()).catch(() => {}).then(() => work(dir, (args) => git(owner, dir, args)));
	queues.set(dir, run);
	return run;
}

async function ensureRepo(owner: string, repo: string, dir: string) {
	if (existsSync(join(dir, 'HEAD'))) return;
	mkdirSync(dir, { recursive: true });
	await git(owner, dir, ['init', '--quiet', '--bare']);
	await git(owner, dir, ['remote', 'add', 'origin', isAzure(owner) ? azureRepoUrl(owner, repo) : `https://${githubHost()}/${owner}/${repo}.git`]);
	// Contents left out now come from the host when something reads them.
	await git(owner, dir, ['config', 'remote.origin.promisor', 'true']);
	await git(owner, dir, ['config', 'remote.origin.partialclonefilter', 'blob:none']);
}

// A PR's head commit, fetched if it isn't here yet. Fetched again at most
// once a minute, so a model's reads in a row don't each ask GitHub. Azure
// DevOps has no ref for a PR's head, so it's fetched by its sha.
const heads = persistent('repo-cache.heads', () => new Map<string, { sha: string; at: number }>());

export function prHead(owner: string, repo: string, number: string): Promise<string> {
	if (isLocal(owner)) return localHead(repo, number);
	const key = `${owner}/${repo}#${number}`;
	const known = heads.get(key);
	if (known && Date.now() - known.at < 60_000) return Promise.resolve(known.sha);
	return inRepo(owner, repo, async (dir) => {
		await ensureRepo(owner, repo, dir);
		const ref = `refs/docent/pull/${number}`;
		const head = isAzure(owner) ? (await pull(owner, repo, number)).head : `refs/pull/${number}/head`;
		await git(owner, dir, ['fetch', '--quiet', '--depth=1', '--filter=blob:none', '--no-tags', 'origin', `+${head}:${ref}`]);
		const sha = (await git(owner, dir, ['rev-parse', ref])).trim();
		heads.set(key, { sha, at: Date.now() });
		return sha;
	});
}

// How files differ between two commits, as GitHub lists a PR's files: each
// with its patch, but none ever left out for its size. A binary file has
// no patch. The commits are fetched by their shas, which works for one
// GitHub still holds though no branch leads to it. The whole tree is
// compared, so a file moved from a path outside those asked for is still
// seen as moved, its patch only what changed in it.
export function changesBetween(owner: string, repo: string, from: string, to: string, paths?: string[]): Promise<PrFile[]> {
	const wanted = paths && new Set(paths);
	return inRepo(owner, repo, async (dir) => {
		if (isLocal(owner)) return (await diffFiles(dir, from, to)).filter((f) => !wanted || wanted.has(f.filename));
		await ensureRepo(owner, repo, dir);
		await git(owner, dir, ['fetch', '--quiet', '--depth=1', '--filter=blob:none', '--no-tags', 'origin', from, to]);
		// Git's usual context, as GitHub's patches have: a deletion's place is
		// told by the line after it.
		const out = await git(owner, dir, ['-c', 'core.quotePath=false', 'diff', '--find-renames', '--no-color', from, to]);
		return filesInDiff(out).filter((f) => !wanted || wanted.has(f.filename));
	});
}

// A path as given by a model: relative to the repo's root, without "./" or
// a leading slash, and never climbing out of it.
function clean(path: string): string {
	const p = path
		.trim()
		.replace(/^\.?\/+/, '')
		.replace(/\/+$/, '');
	if (p.split('/').includes('..')) throw new Error(`"${path}" isn't a path inside the repo.`);
	return p;
}

export function listFiles(owner: string, repo: string, sha: string, dir = ''): Promise<string> {
	return inRepo(
		owner,
		repo,
		async (_, run) => {
			const d = clean(dir);
			const out = await run(['ls-tree', '-r', '--name-only', sha, '--', ...(d ? [d] : [])]);
			const files = out.split('\n').filter(Boolean);
			if (!files.length) return d ? `Nothing at ${d}.` : 'The repo is empty.';
			const shown = files.slice(0, MAX_LIST).join('\n');
			return files.length > MAX_LIST ? `${shown}\n\n(${files.length - MAX_LIST} more; list a narrower directory)` : shown;
		},
		[sha]
	);
}

// A file's lines, numbered, optionally only some of them.
export function readFile(owner: string, repo: string, sha: string, path: string, from?: number, to?: number): Promise<string> {
	return inRepo(
		owner,
		repo,
		async (_, run) => {
			const p = clean(path);
			if (!p) throw new Error("That's the repo's root. list_files shows what's in it.");
			const read = (args: string[]) =>
				run(args).catch((err) => {
					throw new Error(gitFailure(err, `reading ${p}`, GIT_TIMEOUT));
				});
			// The tree is asked first: it's already here, so a path that isn't there
			// is told apart from git failing to fetch a file that is.
			const type = (await read(['ls-tree', sha, '--', p])).split(' ')[1];
			if (type === 'tree') throw new Error(`${p} is a directory. list_files shows what's in it.`);
			if (type !== 'blob') throw new Error(`There's no file at ${p} in the PR's head. list_files shows what's there.`);
			const content = await read(['cat-file', 'blob', `${sha}:${p}`]);
			const lines = content.split('\n');
			const start = Math.max(1, from ?? 1);
			const end = Math.min(lines.length, to ?? lines.length);
			let out = '';
			for (let n = start; n <= end; n++) {
				const line = `${n}: ${lines[n - 1]}\n`;
				if (out.length + line.length > MAX_FILE_BYTES) {
					return `${out}\n(cut off at line ${n - 1} of ${lines.length}; read on from there)`;
				}
				out += line;
			}
			return out;
		},
		[sha]
	);
}

// Lines matching a pattern (an extended regular expression) under a
// directory. A PR's directory is fetched first.
export function searchCode(owner: string, repo: string, sha: string, pattern: string, dir: string): Promise<string> {
	return inRepo(
		owner,
		repo,
		async (repoDir, run) => {
			const d = clean(dir);
			const where = d || 'the repo';
			const failed = (doing: string) => (err: unknown) => {
				throw new Error(gitFailure(err, doing, GIT_TIMEOUT));
			};
			const blobs = await blobsToSearch(run, sha, d, where, failed);
			if (!isLocal(owner)) await fetchMissing(owner, repoDir, blobs, where, failed);
			let out: string;
			try {
				out = await run(['grep', '-n', '-I', '-E', '-e', pattern, sha, '--', ...(d ? [d] : [])]);
			} catch (err) {
				// No match is exit code 1.
				if ((err as { code?: number }).code === 1) return `No matches for /${pattern}/ in ${where}.`;
				throw new Error(gitFailure(err, `searching for /${pattern}/`, GIT_TIMEOUT));
			}
			const lines = out
				.split('\n')
				.filter(Boolean)
				.map((l) => l.slice(sha.length + 1));
			const shown = lines.slice(0, MAX_SEARCH_LINES).join('\n');
			return lines.length > MAX_SEARCH_LINES ? `${shown}\n\n(${lines.length - MAX_SEARCH_LINES} more matches; narrow the pattern or directory)` : shown;
		},
		[sha]
	);
}

// Files at a PR's head with any of the words in them, for a host with no
// search of its own to ask.
export async function filesWithWords(owner: string, repo: string, number: string, words: string[]): Promise<string[]> {
	if (!words.length) return [];
	const sha = await prHead(owner, repo, number);
	return inRepo(owner, repo, async (dir, run) => {
		const failed = (doing: string) => (err: unknown) => {
			throw new Error(gitFailure(err, doing, GIT_TIMEOUT));
		};
		const blobs = await blobsToSearch(run, sha, '', 'the repo', failed, MAX_WHOLE_REPO_FILES);
		await fetchMissing(owner, dir, blobs, 'the repo', failed);
		const args = ['-c', 'core.quotePath=false', 'grep', '-l', '-I', '-i', '-F', ...words.flatMap((w) => ['-e', w]), sha, '--'];
		const out = await run(args).catch((err) => ((err as { code?: number }).code === 1 ? '' : failed('searching the repo')(err)));
		return out
			.split('\n')
			.filter(Boolean)
			.slice(0, 50)
			.map((line) => line.slice(sha.length + 1));
	});
}

type Failed = (doing: string) => (err: unknown) => never;

async function blobsToSearch(run: Git, sha: string, d: string, where: string, failed: Failed, limit = MAX_SEARCH_FILES): Promise<string[]> {
	const tree = await run(['ls-tree', '-r', sha, '--', ...(d ? [d] : [])]).catch(failed(`listing ${where}`));
	const blobs = [...new Set(tree.split('\n').flatMap((l) => (l.split(/\s+/)[1] === 'blob' ? [l.split(/\s+/)[2]] : [])))];
	if (blobs.length > limit) {
		throw new Error(`${d || 'The repo'} has ${blobs.length} files; search a narrower directory (at most ${limit}).`);
	}
	return blobs;
}

// The files a search reads, fetched in one go rather than file by file as
// git would.
async function fetchMissing(owner: string, repoDir: string, blobs: string[], where: string, failed: Failed) {
	const missing = await new Promise<string[]>((resolve, reject) => {
		const child = execFile(
			'git',
			['cat-file', '--batch-check'],
			{ cwd: repoDir, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, maxBuffer: 16 * 1024 * 1024 },
			(err, stdout) =>
				err
					? reject(new Error(gitFailure(err, `checking which files in ${where} are here`, GIT_TIMEOUT)))
					: resolve(stdout.split('\n').flatMap((l) => (l.endsWith(' missing') ? [l.split(' ')[0]] : [])))
		);
		child.stdin?.end(blobs.join('\n') + '\n');
	});
	for (let i = 0; i < missing.length; i += 500) {
		await git(owner, repoDir, [
			'-c',
			'fetch.negotiationAlgorithm=noop',
			'fetch',
			'--quiet',
			'--no-tags',
			'--no-write-fetch-head',
			'--filter=blob:none',
			'origin',
			...missing.slice(i, i + 500)
		]).catch(failed(`fetching files to search ${where}`));
	}
}
