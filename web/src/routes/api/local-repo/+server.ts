import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { badRequest, bodyOf, forbidden, fromThisApp } from '$lib/api/http.server.js';
import { inspectRepo } from '$lib/local/localGit.server.js';

// A local repo to review a branch of: its top level, branches, the one
// checked out and the likely base. Reads a folder on this machine, so only
// Docent's own page may ask.
export const POST: RequestHandler = async ({ request, url }) => {
	if (!fromThisApp(request, url)) return forbidden('A local repo can only be opened from Docent on this machine.');
	const { path } = await bodyOf(request);
	if (typeof path !== 'string' || !path.trim()) return badRequest('A repo path is needed.');
	try {
		return json(await inspectRepo(path.trim()));
	} catch (err) {
		return badRequest((err as Error).message);
	}
};
