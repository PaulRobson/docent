import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { gh, pull } from '../github/gh.server';
import { fetchFileContentAtRef, fetchPrConversation, fetchPrMeta, fetchPrOldSha, fetchPrStatuses, searchRepoCode } from '../github/github.server';
import { fetchRoundFiles } from '../github/range.server';
import { buildReviewPayload, findReviewSince, reviewFileName, reviewMarkdown, saveReview } from '../features/posting/postReview.server';
import { dataDir } from '../storage/dataDir.server';
import { changeRecord, keyFor } from '../storage/store.server';
import { registerLocalReview } from './localRepos.server';
import { LOCAL_OWNER } from './ref';

// A database of its own: another test file's process writing the shared one
// at the same moment fails these with "database is locked".
vi.hoisted(() => {
	process.env.DOCENT_DATA_DIR = `${process.env.DOCENT_DATA_DIR}-wiring`;
});

vi.mock('../github/gh.server', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../github/gh.server')>();
	return { ...actual, gh: vi.fn() };
});

const scratch = mkdtempSync(join(tmpdir(), 'docent-wiring-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

let clock = Date.UTC(2026, 0, 1) / 1000;

function git(dir: string, ...args: string[]): string {
	const date = `${clock++} +0000`;
	return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
}

function commit(dir: string, files: Record<string, string>, message: string): string {
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), content);
		git(dir, 'add', name);
	}
	git(dir, 'commit', '--quiet', '-m', message);
	return git(dir, 'rev-parse', 'HEAD');
}

const payload = {
	event: 'REQUEST_CHANGES' as const,
	body: 'Two things to fix.',
	comments: [
		{ path: 'src/app.ts', body: 'This throws on an empty list.', line: 4, side: 'RIGHT' as const },
		{ path: 'src/app.ts', body: 'Was this meant to go?', line: 2, side: 'LEFT' as const, start_line: 1, start_side: 'LEFT' as const }
	]
};

describe('a local review on the server', () => {
	let dir: string;
	let slug: string;
	let id: string;
	const sha: Record<string, string> = {};

	beforeAll(async () => {
		dir = join(scratch, 'wired repo');
		mkdirSync(dir);
		git(dir, 'init', '--quiet', '--initial-branch=main');
		for (const [key, value] of Object.entries({ 'user.name': 'Test', 'user.email': 'test@example.com', 'commit.gpgsign': 'false', 'core.autocrlf': 'false' }))
			git(dir, 'config', key, value);
		sha.root = commit(dir, { 'src/app.ts': 'export const one = 1;\n', 'README.md': 'Nothing here.\n' }, 'Start');
		git(dir, 'checkout', '--quiet', '-b', 'feature/odd+name');
		sha.first = commit(dir, { 'src/app.ts': 'export const one = 1;\nexport const Needle = 2;\n' }, 'Add a needle');
		sha.last = commit(dir, { 'docs/notes.md': 'the needle is here\n' }, 'Note it');
		({ repo: slug, number: id } = await registerLocalReview(dir, 'feature/odd+name', 'main'));
	});

	beforeEach(() => {
		vi.mocked(gh).mockReset();
	});

	it('reads its branch as a PR, with no author or address', async () => {
		expect(await pull(LOCAL_OWNER, slug, id)).toEqual({
			title: 'feature/odd+name',
			body: 'Add a needle\nNote it',
			htmlUrl: '',
			head: sha.last,
			base: sha.root,
			autoMerge: null
		});
		const meta = await fetchPrMeta(LOCAL_OWNER, slug, id);
		expect(meta).toEqual({
			title: 'feature/odd+name',
			body: 'Add a needle\nNote it',
			htmlUrl: '',
			head: sha.last,
			local: { branch: 'feature/odd+name', base: 'main', path: expect.any(String) }
		});
		expect(basename(meta.local!.path)).toBe('wired repo');
		expect(gh).not.toHaveBeenCalled();
	});

	it('has nothing said on it', async () => {
		expect(await fetchPrConversation(LOCAL_OWNER, slug, id)).toEqual({ prAuthor: '', reviews: [], comments: [], threads: [] });
	});

	it("gives a local review's status, leaving out one that can't be read, without asking GitHub", async () => {
		const { statuses, partial } = await fetchPrStatuses([
			{ owner: LOCAL_OWNER, repo: 'no-such-repo', number: '999' },
			{ owner: LOCAL_OWNER, repo: slug, number: id }
		]);
		expect(statuses).toEqual([
			{
				owner: LOCAL_OWNER,
				repo: slug,
				number: id,
				head: sha.last,
				createdAt: expect.stringMatching(/^2026-01-01T00:\d\d:\d\dZ$/),
				updatedAt: expect.stringMatching(/^2026-01-01T00:\d\d:\d\dZ$/),
				state: 'OPEN',
				unresolved: 0,
				commits: [
					{ sha: sha.first, date: expect.any(String), merge: false },
					{ sha: sha.last, date: expect.any(String), merge: false }
				]
			}
		]);
		expect(partial).toBe(false);
		expect(statuses[0].createdAt < statuses[0].updatedAt).toBe(true);
		expect(gh).not.toHaveBeenCalled();
	});

	it("keeps a local review's status when GitHub fails, marking the answer partial", async () => {
		vi.mocked(gh).mockRejectedValue(new Error('gh is not signed in'));
		const { statuses, partial } = await fetchPrStatuses([
			{ owner: 'octo', repo: 'app', number: '1' },
			{ owner: LOCAL_OWNER, repo: slug, number: id }
		]);
		expect(statuses.map((s) => s.owner)).toEqual([LOCAL_OWNER]);
		expect(partial).toBe(true);
		expect(gh).toHaveBeenCalledTimes(1);
	});

	it("still fails when GitHub's are all there are", async () => {
		vi.mocked(gh).mockRejectedValue(new Error('gh is not signed in'));
		await expect(fetchPrStatuses([{ owner: 'octo', repo: 'app', number: '1' }])).rejects.toThrow('gh is not signed in');
	});

	it('searches its head for any of the words, giving paths', async () => {
		expect((await searchRepoCode(LOCAL_OWNER, slug, 'needle', id)).sort()).toEqual(['docs/notes.md', 'src/app.ts']);
		expect(await searchRepoCode(LOCAL_OWNER, slug, 'haystack', id)).toEqual([]);
		expect(gh).not.toHaveBeenCalled();
	});

	it("reads a file's content at a commit: null when it has no such file, and git's failure otherwise", async () => {
		expect(await fetchFileContentAtRef(LOCAL_OWNER, slug, sha.root, 'src/app.ts')).toBe('export const one = 1;\n');
		expect(await fetchFileContentAtRef(LOCAL_OWNER, slug, sha.root, 'docs/notes.md')).toBeNull();
		await expect(fetchFileContentAtRef(LOCAL_OWNER, slug, 'no-such-ref', 'src/app.ts')).rejects.toThrow(/Git failed reading src\/app.ts/);
	});

	it('writes a saved review as Markdown', () => {
		const review = { path: 'C:/repos/app', branch: 'feature/x', base: 'main', head: 'abc123' };
		expect(reviewMarkdown(review, payload)).toBe(
			[
				'# Review of feature/x',
				'',
				'- Repo: C:/repos/app',
				'- Branch: feature/x',
				'- Base: main',
				'- Head: abc123',
				'- Outcome: Request changes',
				'',
				'Two things to fix.',
				'',
				'## Comments',
				'',
				'### src/app.ts, line 4 (new)',
				'',
				'This throws on an empty list.',
				'',
				'### src/app.ts, lines 1–2 (old)',
				'',
				'Was this meant to go?',
				''
			].join('\n')
		);
	});

	it('names a saved file by its branch made safe, and the time', () => {
		const at = new Date(2026, 0, 2, 3, 4, 5);
		expect(reviewFileName('feature/odd name*', at)).toBe('feature-odd-name--20260102-030405.md');
		expect(reviewFileName('b', at, 3)).toBe('b-20260102-030405-3.md');
		expect(reviewFileName('x'.repeat(80), at)).toBe(`${'x'.repeat(60)}-20260102-030405.md`);
	});

	it("saves each review to a new file in the review's own folder, and finds the newest saved since a time", async () => {
		const since = Date.now() - 2000;
		expect(await findReviewSince(LOCAL_OWNER, slug, id, since)).toBeNull();
		const first = saveReview(slug, id, sha.first, payload);
		const second = saveReview(slug, id, sha.last, { ...payload, event: 'APPROVE' });
		expect(first.url).not.toBe(second.url);
		expect(dirname(first.url)).toBe(dataDir('reviews', slug, id));
		expect(basename(first.url)).toMatch(/^feature-odd-name-\d{8}-\d{6}\.md$/);
		expect(readFileSync(first.url, 'utf8')).toContain('- Outcome: Request changes');
		expect(readFileSync(first.url, 'utf8')).toContain(`- Head: ${sha.first}`);
		expect(readFileSync(second.url, 'utf8')).toContain(`- Head: ${sha.last}`);
		const later = new Date(Date.now() + 1000);
		utimesSync(second.url, later, later);
		expect(await findReviewSince(LOCAL_OWNER, slug, id, since)).toBe(second.url);
		expect(await findReviewSince(LOCAL_OWNER, slug, id, Date.now() + 60_000)).toBeNull();

		git(dir, 'branch', 'other-base', sha.root);
		const other = await registerLocalReview(dir, 'feature/odd+name', 'other-base');
		expect(await findReviewSince(LOCAL_OWNER, slug, other.number, since)).toBeNull();
	});

	it('reads an earlier round at the head it was prepared at, and the latest at its own', async () => {
		changeRecord(keyFor(LOCAL_OWNER, slug, id), (record) => {
			record.preparedHead = sha.last;
			record.rounds = [{ preparedHead: sha.first }];
		});
		const earlier = await fetchRoundFiles(LOCAL_OWNER, slug, id, 0);
		expect(earlier.head).toBe(sha.first);
		expect(earlier.files.map((f) => f.filename)).toEqual(['src/app.ts']);
		const latest = await fetchRoundFiles(LOCAL_OWNER, slug, id);
		expect(latest.head).toBe(sha.last);
		expect(latest.files.map((f) => f.filename)).toEqual(['docs/notes.md', 'src/app.ts']);

		const onNotes = { path: 'docs/notes.md', body: 'Say where.', start: { side: 'new' as const, line: 1 }, end: { side: 'new' as const, line: 1 } };
		const built = await buildReviewPayload(LOCAL_OWNER, slug, id, 'COMMENT', '', [onNotes], earlier.files);
		expect(built.comments).toEqual([]);
		expect(built.body).toContain('Say where.');
	});

	it('saves the latest round against the head its page shows, not the one it was prepared at', async () => {
		changeRecord(keyFor(LOCAL_OWNER, slug, id), (record) => {
			record.preparedHead = sha.first;
			delete record.rounds;
		});
		const latest = await fetchRoundFiles(LOCAL_OWNER, slug, id);
		expect(latest.head).toBe(sha.last);
		expect(latest.files.map((f) => f.filename)).toEqual(['docs/notes.md', 'src/app.ts']);

		const onNotes = { path: 'docs/notes.md', body: 'Say where.', start: { side: 'new' as const, line: 1 }, end: { side: 'new' as const, line: 1 } };
		const built = await buildReviewPayload(LOCAL_OWNER, slug, id, 'COMMENT', '', [onNotes], latest.files);
		expect(built.comments).toEqual([{ path: 'docs/notes.md', body: 'Say where.', line: 1, side: 'RIGHT' }]);
		expect(readFileSync(saveReview(slug, id, latest.head, built).url, 'utf8')).toContain(`- Head: ${sha.last}`);
	});

	it("reads old content where the branch left its base, not at the base's tip", async () => {
		git(dir, 'checkout', '--quiet', 'main');
		const tip = commit(dir, { 'src/app.ts': 'export const one = 1;\nexport const moved = true;\n' }, 'Base moves on');
		git(dir, 'checkout', '--quiet', 'feature/odd+name');
		// Past the few seconds a PR's fields are kept for, so the base's new tip is read.
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
		expect((await pull(LOCAL_OWNER, slug, id)).base).toBe(tip);
		vi.restoreAllMocks();
		expect(await fetchPrOldSha(LOCAL_OWNER, slug, id)).toBe(sha.root);
		expect(await fetchFileContentAtRef(LOCAL_OWNER, slug, await fetchPrOldSha(LOCAL_OWNER, slug, id), 'src/app.ts')).toBe('export const one = 1;\n');
	});

	it("reads an earlier round's old content where the head it was reviewed at left the base", async () => {
		const tip = git(dir, 'rev-parse', 'main');
		git(dir, 'merge', '--quiet', '--no-edit', '-X', 'ours', 'main');
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
		expect((await pull(LOCAL_OWNER, slug, id)).head).not.toBe(sha.last);
		vi.restoreAllMocks();
		changeRecord(keyFor(LOCAL_OWNER, slug, id), (record) => {
			record.rounds = [{ preparedHead: sha.last }];
		});
		expect(await fetchPrOldSha(LOCAL_OWNER, slug, id)).toBe(tip);
		expect(await fetchPrOldSha(LOCAL_OWNER, slug, id, 0)).toBe(sha.root);
		expect(await fetchFileContentAtRef(LOCAL_OWNER, slug, await fetchPrOldSha(LOCAL_OWNER, slug, id, 0), 'src/app.ts')).toBe('export const one = 1;\n');
	});

	it("reads the latest round's old content where its range's last commit left the base", async () => {
		const tip = git(dir, 'rev-parse', 'main');
		changeRecord(keyFor(LOCAL_OWNER, slug, id), (record) => {
			record.range = { after: sha.first, to: sha.last };
		});
		expect(await fetchPrOldSha(LOCAL_OWNER, slug, id)).toBe(sha.root);
		changeRecord(keyFor(LOCAL_OWNER, slug, id), (record) => {
			delete record.range;
		});
		expect(await fetchPrOldSha(LOCAL_OWNER, slug, id)).toBe(tip);
	});

	it('saves the latest round at the head the page showed, though the branch has moved on since', async () => {
		const shown = git(dir, 'rev-parse', 'HEAD');
		const later = commit(dir, { 'docs/late.md': 'late\n' }, 'Late');
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 180_000);
		expect((await pull(LOCAL_OWNER, slug, id)).head).toBe(later);
		vi.restoreAllMocks();

		expect((await fetchRoundFiles(LOCAL_OWNER, slug, id)).head).toBe(later);
		const round = await fetchRoundFiles(LOCAL_OWNER, slug, id, undefined, shown);
		expect(round.head).toBe(shown);
		expect(round.files.map((f) => f.filename)).not.toContain('docs/late.md');

		const onLate = { path: 'docs/late.md', body: 'Too late.', start: { side: 'new' as const, line: 1 }, end: { side: 'new' as const, line: 1 } };
		const built = await buildReviewPayload(LOCAL_OWNER, slug, id, 'COMMENT', '', [onLate], round.files);
		expect(built.comments).toEqual([]);
		expect(built.body).toContain('Too late.');
		expect(readFileSync(saveReview(slug, id, round.head, built).url, 'utf8')).toContain(`- Head: ${shown}`);
	});
});
