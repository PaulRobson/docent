import { basename } from 'node:path';
import { database } from '../storage/store.server.js';
import { persistent } from '../storage/persistent.server.js';
import type { PrRef } from '../types.js';
import { LOCAL_OWNER } from './ref.js';
import { commitOf, liveMergeBase, localHead, topLevel } from './localGit.server.js';

// The local repos and branches under review. A repo is found by its slug,
// the `repo` of its reviews' refs; a review by its id, their `number`. A
// review's base is part of what it is, so its diff never changes base under
// its saved slices.

const db = persistent('local-repo-tables', () => {
	const opened = database();
	opened.exec(`
    CREATE TABLE IF NOT EXISTS local_repos (
      slug TEXT PRIMARY KEY,
      path TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL,
      branch TEXT NOT NULL,
      base TEXT NOT NULL,
      head TEXT NOT NULL,
      UNIQUE (slug, branch, base)
    );
    CREATE TABLE IF NOT EXISTS local_merge_bases (
      review_id INTEGER NOT NULL,
      commit_sha TEXT NOT NULL,
      merge_base TEXT NOT NULL,
      PRIMARY KEY (review_id, commit_sha)
    )
  `);
	return opened;
});

export interface LocalReview {
	path: string;
	branch: string;
	base: string;
	// The branch's head when it was last read.
	head: string;
}

// Registers a review of `branch` against `base` in the repo `path` is in,
// and gives its ref: the same one each time for the same repo, branch and
// base. A review already open is given back as it is, even once its branch
// has been merged and has no commits of its own left, or its branch or base
// deleted.
export async function registerLocalReview(path: string, branch: string, base: string): Promise<PrRef> {
	const top = await topLevel(path);
	const known = knownSlug(top);
	const existing = known && reviewId(known, branch, base);
	if (known && existing) return reopen(known, existing);
	const head = await commitOf(top, branch);
	const baseTip = await commitOf(top, base);
	const mergeBase = await liveMergeBase(top, baseTip, head);
	if (mergeBase === head) throw new Error(`${branch} has no commits beyond where it left ${base}.`);
	const slug = slugFor(top);
	const inserted = db
		.prepare('INSERT INTO local_reviews (slug, branch, base, head) VALUES (?, ?, ?, ?) ON CONFLICT (slug, branch, base) DO NOTHING RETURNING id')
		.get(slug, branch, base, head) as { id: number } | undefined;
	if (!inserted) return reopen(slug, reviewId(slug, branch, base)!);
	storeMergeBase(inserted.id, head, mergeBase);
	return { owner: LOCAL_OWNER, repo: slug, number: String(inserted.id) };
}

// An open review's head is read as any other read of it is, so it's
// never taken from a branch merged since.
async function reopen(slug: string, id: number): Promise<PrRef> {
	await localHead(slug, String(id));
	return { owner: LOCAL_OWNER, repo: slug, number: String(id) };
}

function reviewId(slug: string, branch: string, base: string): number | undefined {
	const row = db.prepare('SELECT id FROM local_reviews WHERE slug = ? AND branch = ? AND base = ?').get(slug, branch, base) as { id: number } | undefined;
	return row?.id;
}

function knownSlug(path: string): string | undefined {
	return (db.prepare('SELECT slug FROM local_repos WHERE path = ?').get(path) as { slug: string } | undefined)?.slug;
}

// The repo's slug: its folder's name, made safe for a ref, and numbered
// when another repo already has it.
function slugFor(path: string): string {
	const known = knownSlug(path);
	if (known) return known;
	const name = basename(path).replace(/[^A-Za-z0-9._-]/g, '-') || 'repo';
	let slug = name;
	for (let n = 2; db.prepare('SELECT 1 FROM local_repos WHERE slug = ?').get(slug); n++) slug = `${name}-${n}`;
	db.prepare('INSERT INTO local_repos (slug, path) VALUES (?, ?)').run(slug, path);
	return slug;
}

export function localRepo(slug: string): string {
	const row = db.prepare('SELECT path FROM local_repos WHERE slug = ?').get(slug) as { path: string } | undefined;
	if (!row) throw new Error(`There's no local repo ${slug}.`);
	return row.path;
}

export function localReview(slug: string, id: string | number): LocalReview {
	const row = db
		.prepare('SELECT r.path, v.branch, v.base, v.head FROM local_reviews v JOIN local_repos r ON r.slug = v.slug WHERE v.slug = ? AND v.id = ?')
		.get(slug, Number(id)) as LocalReview | undefined;
	if (!row) throw new Error(`There's no local review ${slug} #${id}.`);
	return { ...row };
}

export function storeHead(id: string | number, head: string): void {
	db.prepare('UPDATE local_reviews SET head = ? WHERE id = ?').run(head, Number(id));
}

// Store only while `commit` is unmerged. A replace gives the row a new rowid,
// so storedMergeBase's fallback finds the one stored last.
export function storeMergeBase(id: string | number, commit: string, mergeBase: string): void {
	db.prepare('INSERT OR REPLACE INTO local_merge_bases (review_id, commit_sha, merge_base) VALUES (?, ?, ?)').run(Number(id), commit, mergeBase);
}

// The merge-base stored for `commit`, else the one stored for the head last
// read, else the one stored last for the review. The head comes before the
// last stored, which may be an earlier round's.
export function storedMergeBase(id: string | number, commit: string): string | undefined {
	const row = (db.prepare('SELECT merge_base FROM local_merge_bases WHERE review_id = ? AND commit_sha = ?').get(Number(id), commit) ??
		db
			.prepare('SELECT m.merge_base FROM local_merge_bases m JOIN local_reviews v ON v.id = m.review_id AND v.head = m.commit_sha WHERE v.id = ?')
			.get(Number(id)) ??
		db.prepare('SELECT merge_base FROM local_merge_bases WHERE review_id = ? ORDER BY rowid DESC LIMIT 1').get(Number(id))) as
		{ merge_base: string } | undefined;
	return row?.merge_base;
}

export function hasMergeBase(id: string | number, commit: string): boolean {
	return !!db.prepare('SELECT 1 FROM local_merge_bases WHERE review_id = ? AND commit_sha = ?').get(Number(id), commit);
}
