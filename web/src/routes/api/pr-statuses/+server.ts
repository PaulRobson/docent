import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { fetchPrStatuses } from '$lib/github/github.server.js';
import { badRequest, bodyOf, failed, validParams } from '$lib/api/http.server.js';

// Where saved PRs stand now, for the start page. `partial` when GitHub's
// couldn't be read but local branches' could.
export const POST: RequestHandler = async ({ request }) => {
	const prs = (await bodyOf(request)).prs;
	if (!Array.isArray(prs) || prs.length > 200 || !prs.every((p) => p && validParams(String(p.owner), String(p.repo), String(p.number)))) {
		return badRequest('invalid PRs');
	}
	try {
		const { statuses, partial } = await fetchPrStatuses(
			prs.map((p: Record<string, unknown>) => ({ owner: String(p.owner), repo: String(p.repo), number: String(p.number) }))
		);
		return json({ statuses, ...(partial ? { partial } : {}) });
	} catch (err) {
		return failed(err);
	}
};
