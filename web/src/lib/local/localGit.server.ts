import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { persistent } from '../storage/persistent.server.js';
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

// A commit or ref handed to git, refused when git would take it for an option.
export function checkRef(ref: string): string {
	if (ref.startsWith('-')) throw new Error(`"${ref}" isn't a commit or ref: it starts with "-".`);
	return ref;
}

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
	const args = ['merge-base', checkRef(base), checkRef(to)];
	try {
		return (await localGit(path, args)).trim();
	} catch (err) {
		if ((err as { code?: number }).code === 1) throw new Error(`${to.slice(0, 7)} and ${base.slice(0, 7)} have no commit in common.`);
		return failed(`finding where ${to.slice(0, 7)} left ${base.slice(0, 7)}`)(err);
	}
}

async function isAncestor(path: string, commit: string, of: string): Promise<boolean> {
	return localGit(path, ['merge-base', '--is-ancestor', checkRef(commit), checkRef(of)]).then(
		() => true,
		(err) => ((err as { code?: number }).code === 1 ? false : failed(`checking whether ${commit.slice(0, 7)} is merged`)(err))
	);
}

// One head read at a time per review, so an older read can't store its
// head over a newer one's.
const headReads = persistent('local-git.head-reads', () => new Map<string, Promise<unknown>>());

function oneAtATime<T>(id: string, work: () => Promise<T>): Promise<T> {
	const run = (headReads.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
	headReads.set(id, run);
	return run;
}

// Whether `commit` is on `tip`'s first-parent history. The walk stops at
// `commit`'s parents, so it never goes further back than it.
async function onFirstParents(path: string, commit: string, tip: string): Promise<boolean> {
	if (commit === tip) return true;
	const out = await localGit(path, ['rev-list', '--first-parent', checkRef(tip), '--not', `${checkRef(commit)}^@`]).catch(
		failed(`checking whether ${tip.slice(0, 7)} went through ${commit.slice(0, 7)}`)
	);
	return out.split('\n').includes(commit);
}

// Whether work on the branch moved it to `commit`, by the newest entry for
// it in the branch's reflog: a commit, merge, rebase and the like did; a
// reset, a fast-forward or the branch made again moved it onto other work.
// Undefined when the reflog doesn't say: none kept, the entry expired, or
// the branch isn't a local one.
async function movedByWork(path: string, branch: string, commit: string): Promise<boolean | undefined> {
	const out = await localGit(path, ['reflog', 'show', '--format=%H%x00%gs', `refs/heads/${checkRef(branch)}`, '--']).catch(() => '');
	const subject = out
		.split('\n')
		.map((line) => line.split('\0'))
		.find(([sha]) => sha === commit)?.[1];
	if (subject === undefined) return undefined;
	if (/^(reset:|branch: (Reset to|Created from)|checkout:|pull --rebase)/.test(subject) || /^(merge|pull)\b[^:]*: Fast-forward/.test(subject)) return false;
	if (/^(commit|cherry-pick|revert|am|rebase|merge|pull)\b/.test(subject)) return true;
	return undefined;
}

// The review's head: its branch's tip, else the head last read, for a
// branch merged and deleted since. A tip not read before has its
// merge-base kept, for when the branch is merged. One already in the base
// is the review's when the branch's reflog shows work on the branch put it
// there, and not when it shows the branch was moved onto the base's work;
// then the head last read stands. Without a reflog entry for it, it's the
// review's when it carries on from the head last read along its first
// parents.
export function localHead(slug: string, id: string): Promise<string> {
	return oneAtATime(id, async () => {
		const review = localReview(slug, id);
		const head = await resolve(review.path, review.branch);
		if (!head || head === review.head) return review.head;
		if (!hasMergeBase(id, head)) {
			const tip = await resolve(review.path, review.base);
			if (
				tip &&
				(await isAncestor(review.path, head, tip)) &&
				!((await movedByWork(review.path, review.branch, head)) ?? (await onFirstParents(review.path, review.head, head)))
			)
				return review.head;
			if (tip) await localMergeBase(slug, id, tip, head);
		}
		storeHead(id, head);
		return head;
	});
}

// The base's tip; once the base is gone, where the head left it.
export async function localBaseTip(slug: string, id: string): Promise<string> {
	const { path, base } = localReview(slug, id);
	const tip = await resolve(path, base);
	if (tip) return tip;
	const kept = storedMergeBase(id, await localHead(slug, id));
	if (!kept) throw new Error(`${base} isn't a branch or commit in ${path}.`);
	return kept;
}

// Where `to` left `base`, kept while `to` is unmerged. Once `to` is merged
// into `base` git would give `to` itself, and without a base there's
// nothing to ask, so the one kept is given: `to`'s own, else the one kept
// last for the review.
export async function localMergeBase(slug: string, id: string, base: string | undefined, to: string): Promise<string> {
	const { path } = localReview(slug, id);
	const merged = base === undefined || (await isAncestor(path, to, base));
	if (merged) {
		const kept = storedMergeBase(id, to);
		if (kept) return kept;
		if (base === undefined) throw new Error(`Where ${to.slice(0, 7)} left the base isn't known, and the base is gone.`);
	}
	const mergeBase = await liveMergeBase(path, base, to);
	if (!merged) storeMergeBase(id, to, mergeBase);
	return mergeBase;
}

// How files differ between two commits, as GitHub lists a PR's files,
// whatever the repo's own diff settings. A submodule is listed as the
// commit it points at.
export async function diffFiles(path: string, from: string, to: string): Promise<PrFile[]> {
	const out = await localGit(path, [
		'-c',
		'core.quotePath=false',
		'-c',
		'diff.noprefix=false',
		'-c',
		'diff.suppressBlankEmpty=false',
		'diff',
		'--no-color',
		'--no-ext-diff',
		'--no-textconv',
		'--submodule=short',
		'--ignore-submodules=none',
		'--src-prefix=a/',
		'--dst-prefix=b/',
		'-U3',
		'--find-renames',
		checkRef(from),
		checkRef(to)
	]).catch(failed(`comparing ${from.slice(0, 7)} with ${to.slice(0, 7)}`));
	return filesInDiff(out);
}

// Where the review's diff starts and ends: its head, and where that left its base.
async function span(slug: string, id: string): Promise<{ path: string; from: string; to: string }> {
	const { path, base } = localReview(slug, id);
	const to = await localHead(slug, id);
	return { path, from: await localMergeBase(slug, id, await resolve(path, base), to), to };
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
	const entry = await localGit(path, ['ls-tree', checkRef(ref), '--', file]).catch(failed(`reading ${file}`));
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
