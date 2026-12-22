import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { badRequest, bodyOf, forbidden, fromThisApp } from '$lib/api/http.server.js';
import { registerLocalReview } from '$lib/local/localRepos.server.js';

// Opens a review of a local branch against a base, and gives its ref: the
// same one again for the same repo, branch and base.
export const POST: RequestHandler = async ({ request, url }) => {
	if (!fromThisApp(request, url)) return forbidden('A local branch can only be opened from Docent on this machine.');
	const { path, branch, base } = await bodyOf(request);
	if (![path, branch, base].every((v) => typeof v === 'string' && v.trim())) return badRequest('A repo path, branch and base are needed.');
	try {
		return json(await registerLocalReview(path.trim(), branch.trim(), base.trim()));
	} catch (err) {
		return badRequest((err as Error).message);
	}
};
