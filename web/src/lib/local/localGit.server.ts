import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { filesInDiff } from '../github/diffFiles.js';
import { gitFailure } from '../github/gitError.js';
import type { PrFile } from '../github/github.server.js';
import type { PrCommit } from '../types.js';
import { hasMergeBase, localReview, storedMergeBase, storeHead, storeMergeBase } from './localRepos.server.js';

const execFileAsync = promisify(execFile);

// A local branch's review, read from its repo with git. Only commits are
// read, never the working tree, and a partial clone's missing objects are
// never fetched: git fails with its own message instead.

const GIT_TIMEOUT = 120_000;

// Rejects with execFile's error, whose `code` is git's exit code.
export async function localGit(path: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync('git', ['-C', path, ...args], {
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
		maxBuffer: 256 * 1024 * 1024,
		timeout: GIT_TIMEOUT
	});
	return stdout;
}

const failed = (doing: string) => (err: unknown) => {
	throw new Error(gitFailure(err, doing, GIT_TIMEOUT));
};

// The top level of the repo `path` is in.
export async function topLevel(path: string): Promise<string> {
	return (await localGit(path, ['rev-parse', '--show-toplevel']).catch(failed(`reading ${path}`))).trim();
}

// The commit a branch or other ref names, or undefined when it names none.
async function resolve(path: string, ref: string): Promise<string | undefined> {
	if (ref.startsWith('-')) return undefined;
	try {
		return (await localGit(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
	} catch (err) {
		if ((err as { code?: number }).code === 1) return undefined;
		return failed(`reading ${ref}`)(err);
	}
}

export async function commitOf(path: string, ref: string): Promise<string> {
	const sha = await resolve(path, ref);
	if (!sha) throw new Error(`${ref} isn't a branch or commit in ${path}.`);
	return sha;
}

export async function liveMergeBase(path: string, base: string, to: string): Promise<string> {
	try {
		return (await localGit(path, ['merge-base', base, to])).trim();
	} catch (err) {
		if ((err as { code?: number }).code === 1) throw new Error(`${to.slice(0, 7)} and ${base.slice(0, 7)} have no commit in common.`);
		return failed(`finding where ${to.slice(0, 7)} left ${base.slice(0, 7)}`)(err);
	}
}

// The review's head: its branch's tip, else the head last read, for a
// branch merged and deleted since. A head not seen before has its
// merge-base kept, for when the branch is merged.
export async function localHead(slug: string, id: string): Promise<string> {
	const review = localReview(slug, id);
	const head = await resolve(review.path, review.branch);
	if (!head) return review.head;
	if (head !== review.head) storeHead(id, head);
	if (!hasMergeBase(id, head)) await localMergeBase(slug, id, await localBaseTip(slug, id), head);
	return head;
}

export async function localBaseTip(slug: string, id: string): Promise<string> {
	const { path, base } = localReview(slug, id);
	return commitOf(path, base);
}

// Where `to` left `base`, kept while `to` is unmerged. Once `to` is merged
// into `base` git would give `to` itself, so the one kept is given: `to`'s
// own, else the one kept last for the review.
export async function localMergeBase(slug: string, id: string, base: string, to: string): Promise<string> {
	const { path } = localReview(slug, id);
	const merged = await localGit(path, ['merge-base', '--is-ancestor', to, base]).then(
		() => true,
		(err) => ((err as { code?: number }).code === 1 ? false : failed(`checking whether ${to.slice(0, 7)} is merged`)(err))
	);
	if (merged) {
		const kept = storedMergeBase(id, to);
		if (kept) return kept;
	}
	const mergeBase = await liveMergeBase(path, base, to);
	if (!merged) storeMergeBase(id, to, mergeBase);
	return mergeBase;
}

// How files differ between two commits, as GitHub lists a PR's files,
// whatever the repo's own diff settings.
export async function diffFiles(path: string, from: string, to: string): Promise<PrFile[]> {
	const out = await localGit(path, [
		'-c',
		'core.quotePath=false',
		'-c',
		'diff.noprefix=false',
		'diff',
		'--no-color',
		'--no-ext-diff',
		'--no-textconv',
		'--src-prefix=a/',
		'--dst-prefix=b/',
		'-U3',
		'--find-renames',
		from,
		to
	]).catch(failed(`comparing ${from.slice(0, 7)} with ${to.slice(0, 7)}`));
	return filesInDiff(out);
}

// Where the review's diff starts and ends: its head, and where that left its base.
async function span(slug: string, id: string): Promise<{ path: string; from: string; to: string }> {
	const { path } = localReview(slug, id);
	const to = await localHead(slug, id);
	return { path, from: await localMergeBase(slug, id, await localBaseTip(slug, id), to), to };
}

export async function localFiles(slug: string, id: string): Promise<PrFile[]> {
	const { path, from, to } = await span(slug, id);
	return diffFiles(path, from, to);
}

// The branch's own commits, oldest first, as GitHub lists a PR's.
export async function localCommits(slug: string, id: string): Promise<PrCommit[]> {
	const { path, from, to } = await span(slug, id);
	const out = await localGit(path, ['log', '--no-show-signature', '--reverse', '--format=%H%x00%P%x00%aI%x00%s', `${from}..${to}`]).catch(
		failed("listing the branch's commits")
	);
	return out
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const [sha, parents, date, message] = line.split('\0');
			const parentShas = parents.split(' ').filter(Boolean);
			return { sha, parent: parentShas[0], date: new Date(date).toISOString().replace('.000Z', 'Z'), message, merge: parentShas.length > 1 };
		});
}

// A file's content at a commit, or null when it has no file there.
export async function localFileAt(path: string, ref: string, file: string): Promise<string | null> {
	const entry = await localGit(path, ['ls-tree', ref, '--', file]).catch(failed(`reading ${file}`));
	if (entry.split(/\s+/)[1] !== 'blob') return null;
	return localGit(path, ['show', '--no-textconv', `${ref}:${file}`]).catch(failed(`reading ${file}`));
}

// What the review is called and says, as a PR's title and body: the
// branch's name and its commits' subjects. `base` is the base's tip.
export async function localMeta(slug: string, id: string): Promise<{ title: string; body: string; head: string; base: string }> {
	const { branch } = localReview(slug, id);
	const commits = await localCommits(slug, id);
	return { title: branch, body: commits.map((c) => c.message).join('\n'), head: await localHead(slug, id), base: await localBaseTip(slug, id) };
}

// A repo to start a review in: its top level, its branches, the one
// checked out, and the base a branch most likely left: the one origin's
// HEAD names, else main or master.
export async function inspectRepo(path: string): Promise<{ path: string; branches: string[]; current: string | null; defaultBase: string | null }> {
	const top = await topLevel(path);
	const refs = await localGit(top, ['for-each-ref', '--format=%(symref)%00%(refname:short)', 'refs/heads', 'refs/remotes']).catch(failed('listing branches'));
	const branches = refs
		.split('\n')
		.filter(Boolean)
		.flatMap((l) => {
			const [symref, name] = l.split('\0');
			return symref ? [] : [name];
		});
	const short = (ref: string) =>
		localGit(top, ['symbolic-ref', '--quiet', '--short', ref]).then(
			(out) => out.trim() || null,
			() => null
		);
	const current = await short('HEAD');
	const origin = await short('refs/remotes/origin/HEAD');
	const defaultBase = (origin && branches.includes(origin) ? origin : null) ?? ['main', 'master'].find((b) => branches.includes(b)) ?? null;
	return { path: top, branches, current, defaultBase };
}
