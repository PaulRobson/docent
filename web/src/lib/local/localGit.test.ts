import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { listFiles, searchCode } from '../github/repoCache.server';
import {
	diffFiles,
	inspectRepo,
	liveMergeBase,
	localBaseTip,
	localCommits,
	localFileAt,
	localFiles,
	localHead,
	localMergeBase,
	localMeta
} from './localGit.server';
import { localRepo, localReview, registerLocalReview, storedMergeBase, storeHead, storeMergeBase } from './localRepos.server';
import { LOCAL_OWNER } from './ref';

// A database of its own: another test file's process writing the shared one
// at the same moment fails these with "database is locked".
vi.hoisted(() => {
	process.env.DOCENT_DATA_DIR = `${process.env.DOCENT_DATA_DIR}-local`;
});

const scratch = mkdtempSync(join(tmpdir(), 'docent-local-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Each commit a second after the last, so commits sort the same every run.
let clock = Date.UTC(2026, 0, 1) / 1000;

function git(dir: string, ...args: string[]): string {
	const date = `${clock++} +0000`;
	return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
}

function newRepo(...parts: string[]): string {
	const dir = join(scratch, ...parts);
	mkdirSync(dir, { recursive: true });
	git(dir, 'init', '--quiet', '--initial-branch=main');
	for (const [key, value] of Object.entries({
		'user.name': 'Test',
		'user.email': 'test@example.com',
		'commit.gpgsign': 'false',
		'core.autocrlf': 'false'
	}))
		git(dir, 'config', key, value);
	return dir;
}

function commit(dir: string, files: Record<string, string | null>, message: string): string {
	for (const [name, content] of Object.entries(files)) {
		if (content === null) git(dir, 'rm', '--quiet', name);
		else {
			writeFileSync(join(dir, name), content);
			git(dir, 'add', name);
		}
	}
	git(dir, 'commit', '--quiet', '-m', message);
	return git(dir, 'rev-parse', 'HEAD');
}

const lines = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join('\n') + '\n';

describe('a local branch', () => {
	let dir: string;
	let slug: string;
	let id: string;
	const sha: Record<string, string> = {};

	beforeAll(async () => {
		dir = newRepo('feature-repo');
		sha.root = commit(dir, { 'changed.txt': lines(5, 'line'), 'rename-me.txt': lines(10, 'moving'), 'delete-me.txt': 'bye\n', 'base.txt': 'base\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'feature');
		git(dir, 'mv', 'rename-me.txt', 'renamed.txt');
		sha.first = commit(
			dir,
			{ 'added.txt': 'new\n', 'changed.txt': lines(5, 'line').replace('line 3', 'line three'), 'delete-me.txt': null, 'empty.txt': '' },
			'Add, change, move and delete'
		);
		git(dir, 'checkout', '--quiet', 'main');
		sha.base = commit(dir, { 'base.txt': 'base moved on\n' }, 'Base moves on');
		git(dir, 'checkout', '--quiet', 'feature');
		git(dir, 'merge', '--quiet', '--no-edit', 'main');
		sha.merge = git(dir, 'rev-parse', 'HEAD');
		sha.last = commit(dir, { 'added.txt': 'new\nand more\n' }, 'Add more\n\nWith a body.');
		({ repo: slug, number: id } = await registerLocalReview(dir, 'feature', 'main'));
	});

	const expectedFiles = [
		{ filename: 'added.txt', status: 'added', additions: 2, deletions: 0 },
		{ filename: 'changed.txt', status: 'modified', additions: 1, deletions: 1 },
		{ filename: 'delete-me.txt', status: 'removed', additions: 0, deletions: 1 },
		{ filename: 'empty.txt', status: 'added', additions: 0, deletions: 0 },
		{ filename: 'renamed.txt', status: 'renamed', additions: 0, deletions: 0, previous_filename: 'rename-me.txt' }
	];

	it('lists what the branch changed since it left its base, not what came from the base', async () => {
		const files = await localFiles(slug, id);
		expect(files).toMatchObject(expectedFiles);
		expect(files.find((f) => f.filename === 'empty.txt')?.patch).toBeUndefined();
		expect(files.find((f) => f.filename === 'changed.txt')?.patch).toBe('@@ -1,5 +1,5 @@\n line 1\n line 2\n-line 3\n+line three\n line 4\n line 5');
	});

	it('lists its commits oldest first, marking the merge', async () => {
		expect(await localCommits(slug, id)).toEqual([
			{ sha: sha.first, parent: sha.root, date: expect.stringMatching(/^2026-01-01T00:\d\d:\d\dZ$/), message: 'Add, change, move and delete', merge: false },
			{ sha: sha.merge, parent: sha.first, date: expect.any(String), message: expect.stringContaining('Merge'), merge: true },
			{ sha: sha.last, parent: sha.merge, date: expect.any(String), message: 'Add more', merge: false }
		]);
	});

	it('reads a file at a commit, and null for one not there', async () => {
		expect(await localFileAt(dir, sha.last, 'added.txt')).toBe('new\nand more\n');
		expect(await localFileAt(dir, sha.last, 'empty.txt')).toBe('');
		expect(await localFileAt(dir, sha.last, 'delete-me.txt')).toBeNull();
		expect(await localFileAt(dir, sha.root, 'added.txt')).toBeNull();
	});

	it('is titled by its branch, with its commits as its body', async () => {
		expect(await localMeta(slug, id)).toEqual({
			title: 'feature',
			body: `Add, change, move and delete\n${(await localCommits(slug, id))[1].message}\nAdd more`,
			head: sha.last,
			base: sha.base
		});
	});

	it('is the same review when opened again, and another for another base', async () => {
		git(dir, 'branch', 'other-base', sha.root);
		expect((await registerLocalReview(join(dir, '.'), 'feature', 'main')).number).toBe(id);
		const other = await registerLocalReview(dir, 'feature', 'other-base');
		expect(other.repo).toBe(slug);
		expect(other.number).not.toBe(id);
	});

	it('gives the same results whatever the repo says about prefixes and signatures', async () => {
		const files = await localFiles(slug, id);
		const commits = await localCommits(slug, id);
		git(dir, 'config', 'diff.noprefix', 'true');
		git(dir, 'config', 'log.showSignature', 'true');
		try {
			expect(await localFiles(slug, id)).toEqual(files);
			expect(await localCommits(slug, id)).toEqual(commits);
		} finally {
			git(dir, 'config', '--unset', 'diff.noprefix');
			git(dir, 'config', '--unset', 'log.showSignature');
		}
	});

	it('keeps its diff once merged into its base, and once its branch is deleted', async () => {
		const files = await localFiles(slug, id);
		const commits = await localCommits(slug, id);
		expect(await localMergeBase(slug, id, sha.base, sha.first)).toBe(sha.root);
		expect(await localMergeBase(slug, id, sha.base, sha.last)).toBe(sha.base);

		git(dir, 'checkout', '--quiet', 'main');
		git(dir, 'merge', '--quiet', '--no-ff', '--no-edit', 'feature');
		const tip = await localBaseTip(slug, id);
		expect(tip).not.toBe(sha.base);
		expect(await localMergeBase(slug, id, tip, sha.first)).toBe(sha.root);
		expect(await localMergeBase(slug, id, tip, sha.last)).toBe(sha.base);
		expect(await localFiles(slug, id)).toEqual(files);
		expect(await localCommits(slug, id)).toEqual(commits);

		git(dir, 'branch', '--force', 'feature', 'main');
		expect(await localHead(slug, id)).toBe(sha.last);
		expect(localReview(slug, id).head).toBe(sha.last);
		expect(await localFiles(slug, id)).toEqual(files);
		expect(await localCommits(slug, id)).toEqual(commits);
		expect((await registerLocalReview(dir, 'feature', 'main')).number).toBe(id);
		expect(localReview(slug, id).head).toBe(sha.last);

		git(dir, 'checkout', '--quiet', 'main');
		commit(dir, { 'base.txt': 'base moved on again\n' }, 'Base moves on again');
		git(dir, 'branch', '--force', 'feature', 'main');
		expect(await localHead(slug, id)).toBe(sha.last);
		expect(await localFiles(slug, id)).toEqual(files);

		git(dir, 'branch', '--quiet', '-D', 'feature');
		expect(await localHead(slug, id)).toBe(sha.last);
		expect(localReview(slug, id).head).toBe(sha.last);
		expect(await localFiles(slug, id)).toEqual(files);
		expect(await localCommits(slug, id)).toEqual(commits);
		expect(await registerLocalReview(dir, 'feature', 'main')).toEqual({ owner: LOCAL_OWNER, repo: slug, number: id });
	});
});

describe('a local branch merged into its base by a merge commit before it was read again', () => {
	it('takes the commits added since it was last read', async () => {
		const dir = newRepo('merged-unread');
		commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'feature');
		const h1 = commit(dir, { 'b.txt': 'b\n' }, 'First');
		const { repo: slug, number: id } = await registerLocalReview(dir, 'feature', 'main');
		const h2 = commit(dir, { 'c.txt': 'c\n' }, 'Second');
		git(dir, 'checkout', '--quiet', 'main');
		git(dir, 'merge', '--quiet', '--no-ff', '--no-edit', 'feature');

		expect(localReview(slug, id).head).toBe(h1);
		expect(await localHead(slug, id)).toBe(h2);
		expect((await localFiles(slug, id)).map((f) => f.filename)).toEqual(['b.txt', 'c.txt']);
		expect((await localCommits(slug, id)).map((c) => c.sha)).toEqual([h1, h2]);
	});
});

describe('a local branch its base was fast-forwarded to before it was read again', () => {
	it('takes the commits added since it was last read', async () => {
		const dir = newRepo('fast-forwarded-unread');
		commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'feature');
		const h1 = commit(dir, { 'b.txt': 'b\n' }, 'First');
		const { repo: slug, number: id } = await registerLocalReview(dir, 'feature', 'main');
		const h2 = commit(dir, { 'c.txt': 'c\n' }, 'Second');
		git(dir, 'checkout', '--quiet', 'main');
		git(dir, 'merge', '--quiet', '--ff-only', 'feature');

		expect(localReview(slug, id).head).toBe(h1);
		expect(await localHead(slug, id)).toBe(h2);
		expect((await localFiles(slug, id)).map((f) => f.filename)).toEqual(['b.txt', 'c.txt']);
		expect((await localCommits(slug, id)).map((c) => c.sha)).toEqual([h1, h2]);
	});
});

describe('a local branch moved onto its base after the base took it in', () => {
	// The base fast-forwarded to the branch's head, then moved on; the
	// branch is then moved up to the base, which the graph alone can't tell
	// from the branch's own work.
	async function mergedThenMovedOn(name: string) {
		const dir = newRepo(name);
		commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'feature');
		const h1 = commit(dir, { 'b.txt': 'b\n' }, 'First');
		const { repo: slug, number: id } = await registerLocalReview(dir, 'feature', 'main');
		git(dir, 'checkout', '--quiet', 'main');
		git(dir, 'merge', '--quiet', '--ff-only', 'feature');
		commit(dir, { 'c.txt': 'c\n' }, 'Base work');
		commit(dir, { 'd.txt': 'd\n' }, 'More base work');
		return { dir, slug, id, h1 };
	}

	it('keeps the head last read when the branch is fast-forwarded by a merge of the base', async () => {
		const { dir, slug, id, h1 } = await mergedThenMovedOn('moved-by-merge');
		git(dir, 'checkout', '--quiet', 'feature');
		git(dir, 'merge', '--quiet', 'main');
		expect(await localHead(slug, id)).toBe(h1);
		expect((await localFiles(slug, id)).map((f) => f.filename)).toEqual(['b.txt']);
	});

	it('keeps the head last read when the branch is moved by force', async () => {
		const { dir, slug, id, h1 } = await mergedThenMovedOn('moved-by-force');
		git(dir, 'branch', '--force', 'feature', 'main');
		expect(await localHead(slug, id)).toBe(h1);
		expect((await localFiles(slug, id)).map((f) => f.filename)).toEqual(['b.txt']);
	});
});

describe('a merge-base for a commit with none stored', () => {
	it("is the head last read's, not one stored later for an earlier commit", async () => {
		const dir = newRepo('fallback');
		const root = commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'feature');
		const head = commit(dir, { 'b.txt': 'b\n' }, 'Work');
		const { number: id } = await registerLocalReview(dir, 'feature', 'main');
		storeMergeBase(id, 'e'.repeat(40), 'f'.repeat(40));
		expect(storedMergeBase(id, 'd'.repeat(40))).toBe(root);
		storeHead(id, 'c'.repeat(40));
		expect(storedMergeBase(id, 'd'.repeat(40))).toBe('f'.repeat(40));
		storeHead(id, head);
	});
});

describe('a local branch whose base is deleted', () => {
	it('keeps where it left the base, for its files, commits and meta', async () => {
		const dir = newRepo('base-gone');
		const root = commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'work');
		const first = commit(dir, { 'b.txt': 'b\n' }, 'Work');
		const { repo: slug, number: id } = await registerLocalReview(dir, 'work', 'main');
		git(dir, 'branch', '--quiet', '-D', 'main');
		expect((await registerLocalReview(dir, 'work', 'main')).number).toBe(id);
		await expect(registerLocalReview(dir, 'work', 'gone-too')).rejects.toThrow(/isn't a branch or commit/);

		expect((await localFiles(slug, id)).map((f) => f.filename)).toEqual(['b.txt']);
		expect(await localMeta(slug, id)).toEqual({ title: 'work', body: 'Work', head: first, base: root });
		expect(await localMergeBase(slug, id, undefined, first)).toBe(root);

		const second = commit(dir, { 'c.txt': 'c\n' }, 'More work');
		expect(await localHead(slug, id)).toBe(second);
		expect((await localFiles(slug, id)).map((f) => f.filename)).toEqual(['b.txt', 'c.txt']);
		expect((await localCommits(slug, id)).map((c) => c.sha)).toEqual([first, second]);
	});
});

describe('a local diff', () => {
	it('lists a submodule as the commit it points at, whatever the repo says about submodules and blank lines', async () => {
		const dir = newRepo('submodule');
		const pointer = (n: number) => String(n).repeat(40);
		writeFileSync(join(dir, 'file.txt'), 'one\n\ntwo\nthree\n');
		git(dir, 'add', 'file.txt');
		git(dir, 'update-index', '--add', '--cacheinfo', `160000,${pointer(1)},zsub`);
		git(dir, 'commit', '--quiet', '-m', 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'bump');
		writeFileSync(join(dir, 'file.txt'), 'one\n\ntwo\n3\n');
		git(dir, 'add', 'file.txt');
		git(dir, 'update-index', '--cacheinfo', `160000,${pointer(2)},zsub`);
		git(dir, 'commit', '--quiet', '-m', 'Bump');
		for (const [key, value] of Object.entries({
			'diff.submodule': 'log',
			'diff.ignoreSubmodules': 'all',
			'diff.suppressBlankEmpty': 'true',
			'diff.noprefix': 'true'
		}))
			git(dir, 'config', key, value);
		const { repo: slug, number: id } = await registerLocalReview(dir, 'bump', 'main');

		expect(await localFiles(slug, id)).toEqual([
			{ filename: 'file.txt', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1,4 +1,4 @@\n one\n \n two\n-three\n+3' },
			{
				filename: 'zsub',
				status: 'modified',
				additions: 1,
				deletions: 1,
				patch: `@@ -1 +1 @@\n-Subproject commit ${pointer(1)}\n+Subproject commit ${pointer(2)}`
			}
		]);
	});

	it('refuses a commit that git would take for an option', async () => {
		const dir = newRepo('options');
		const root = commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'work');
		commit(dir, { 'b.txt': 'b\n' }, 'Work');
		const { repo: slug, number: id } = await registerLocalReview(dir, 'work', 'main');
		const refused = /starts with "-"/;
		await expect(diffFiles(dir, '--output=out.txt', root)).rejects.toThrow(refused);
		await expect(diffFiles(dir, root, '--output=out.txt')).rejects.toThrow(refused);
		await expect(liveMergeBase(dir, '--all', root)).rejects.toThrow(refused);
		await expect(localMergeBase(slug, id, root, '--all')).rejects.toThrow(refused);
		await expect(localFileAt(dir, '--output=out.txt', 'a.txt')).rejects.toThrow(refused);
		await expect(listFiles(LOCAL_OWNER, slug, '--output=out.txt')).rejects.toThrow(refused);
		await expect(searchCode(LOCAL_OWNER, slug, '--output=out.txt', 'a', '')).rejects.toThrow(refused);
	});
});

describe('searching a local repo', () => {
	it('finds matches, and refuses a directory with too many files to search', async () => {
		const dir = newRepo('search');
		const root = commit(dir, { 'a.txt': 'needle\n' }, 'Start');
		// One fast-import, as writing and adding thousands of files takes too long.
		const files = Array.from({ length: 4001 }, (_, i) => `M 100644 inline many/f${i}.txt\ndata ${`hay ${i}\n`.length}\nhay ${i}\n`);
		const stream = `commit refs/heads/work\ncommitter Test <test@example.com> ${clock++} +0000\ndata 10\nMany files\nfrom refs/heads/main\n${files.join('')}`;
		execFileSync('git', ['-C', dir, 'fast-import', '--quiet'], { input: stream });
		const head = git(dir, 'rev-parse', 'work');
		const { repo: slug } = await registerLocalReview(dir, 'work', 'main');

		expect(await searchCode(LOCAL_OWNER, slug, root, 'needle', '')).toBe('a.txt:1:needle');
		await expect(searchCode(LOCAL_OWNER, slug, head, 'hay', 'many')).rejects.toThrow('many has 4001 files; search a narrower directory (at most 4000).');
	});
});

describe('registering a local branch', () => {
	it('refuses a branch with no commits of its own, and one that does not resolve', async () => {
		const dir = newRepo('empty-branch');
		commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'branch', 'nothing-new');
		await expect(registerLocalReview(dir, 'nothing-new', 'main')).rejects.toThrow(/no commits beyond/);
		await expect(registerLocalReview(dir, 'no-such-branch', 'main')).rejects.toThrow(/isn't a branch or commit/);
		await expect(registerLocalReview(dir, 'main', 'no-such-base')).rejects.toThrow(/isn't a branch or commit/);
	});

	it('gives two repos with the same folder name their own slugs, and keeps each one', async () => {
		const repos = ['one', 'two'].map((parent) => {
			const dir = newRepo(parent, 'same name');
			commit(dir, { 'a.txt': 'a\n' }, 'Start');
			git(dir, 'checkout', '--quiet', '-b', 'work');
			commit(dir, { 'b.txt': 'b\n' }, 'Work');
			return dir;
		});
		const first = await registerLocalReview(repos[0], 'work', 'main');
		const second = await registerLocalReview(repos[1], 'work', 'main');
		expect(first).toMatchObject({ owner: '_local', repo: 'same-name' });
		expect(second.repo).toBe('same-name-2');
		expect((await registerLocalReview(repos[0], 'work', 'main')).repo).toBe('same-name');
		expect(localRepo(second.repo)).toBe((await inspectRepo(repos[1])).path);
	});
});

describe('inspectRepo', () => {
	it('gives the top level, branches, the one checked out, and the likely base', async () => {
		const dir = newRepo('inspected');
		commit(dir, { 'a.txt': 'a\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'work');
		mkdirSync(join(dir, 'sub'));
		const repo = await inspectRepo(join(dir, 'sub'));
		expect(repo.path.replace(/\//g, '\\').toLowerCase()).toBe(dir.replace(/\//g, '\\').toLowerCase());
		expect(repo.branches.sort()).toEqual(['main', 'work']);
		expect(repo).toMatchObject({ current: 'work', defaultBase: 'main' });

		git(dir, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
		git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
		git(dir, 'checkout', '--quiet', '--detach');
		const withOrigin = await inspectRepo(dir);
		expect(withOrigin.branches.sort()).toEqual(['main', 'origin/trunk', 'work']);
		expect(withOrigin).toMatchObject({ current: null, defaultBase: 'origin/trunk' });
	});

	it("refuses a folder that isn't in a git repo, with git's message", async () => {
		const dir = join(scratch, 'not-a-repo');
		mkdirSync(dir);
		await expect(inspectRepo(dir)).rejects.toThrow(/Git failed reading .*not a git repository/);
		await expect(inspectRepo(join(scratch, 'missing'))).rejects.toThrow(/Git failed reading/);
	});
});
