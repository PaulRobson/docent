import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inspectRepo, localBaseTip, localCommits, localFileAt, localFiles, localHead, localMergeBase, localMeta } from './localGit.server';
import { localRepo, localReview, registerLocalReview } from './localRepos.server';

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

		git(dir, 'branch', '--quiet', '-D', 'feature');
		expect(await localHead(slug, id)).toBe(sha.last);
		expect(localReview(slug, id).head).toBe(sha.last);
		expect(await localFiles(slug, id)).toEqual(files);
		expect(await localCommits(slug, id)).toEqual(commits);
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
