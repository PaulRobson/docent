import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { fetchFileContentAtRef, fetchPrOldSha } from '$lib/github/github.server.js';
import { badRequest, failed, validParams } from '$lib/api/http.server.js';

// A file's old content: with `round`, as an earlier round's diff starts.
export const GET: RequestHandler = async ({ params: { owner, repo, number }, url }) => {
	const path = url.searchParams.get('path');
	const roundParam = url.searchParams.get('round');
	const round = roundParam === null ? undefined : roundParam === '' ? NaN : Number(roundParam);
	if (!validParams(owner, repo, number) || !path) return badRequest('invalid owner, repo, number, or path');
	if (round !== undefined && !(Number.isInteger(round) && round >= 0)) return badRequest('invalid round');
	try {
		const oldSha = await fetchPrOldSha(owner, repo, number, round);
		return json({ content: await fetchFileContentAtRef(owner, repo, oldSha, path) });
	} catch (err) {
		return failed(err);
	}
};
