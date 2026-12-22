import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { badRequest, bodyOf, failed, forbidden, fromThisApp, validParams } from '$lib/api/http.server.js';
import { pull } from '$lib/github/gh.server.js';
import { buildReviewPayload, postReviewPayload, saveReview, type CommentToPost, type ReviewEvent } from '$lib/features/posting/postReview.server.js';
import { fetchRoundFiles } from '$lib/github/range.server.js';
import { isLocal } from '$lib/local/ref.js';

// With dryRun, returns exactly what would be sent without sending it. With
// pending, the review is left for the reviewer to submit on GitHub. A local
// branch's review is saved to a file instead, as read in the round it's
// from (the latest unless `round` says), at the `head` the page showed
// for the latest round, and its path given as `url`.
export const POST: RequestHandler = async ({ params: { owner, repo, number }, request, url }) => {
	const body = await bodyOf(request);
	const event = body.event as ReviewEvent | undefined;
	const comments = body.comments as CommentToPost[] | undefined;
	if (!validParams(owner, repo, number) || (event !== 'COMMENT' && event !== 'APPROVE' && event !== 'REQUEST_CHANGES') || !Array.isArray(comments)) {
		return badRequest('invalid review');
	}
	const round = body.round === undefined ? undefined : Number(body.round);
	if (round !== undefined && !(Number.isInteger(round) && round >= 0)) return badRequest('invalid round');
	const local = isLocal(owner);
	if (local && !body.dryRun && !fromThisApp(request, url)) return forbidden('A review can only be saved from Docent on this machine.');
	try {
		const summary = typeof body.summary === 'string' ? body.summary : '';
		const shown = round === undefined && typeof body.head === 'string' && /^[0-9a-f]{40}$/.test(body.head) ? body.head : undefined;
		const reviewed = local ? await fetchRoundFiles(owner, repo, number, round, shown) : undefined;
		const payload = await buildReviewPayload(owner, repo, number, local || body.pending !== true ? event : undefined, summary, comments, reviewed?.files);
		// Approving can set off auto-merge: asked again here, as it may have
		// been turned on since the page loaded.
		if (body.dryRun) {
			const autoMerge = payload.event === 'APPROVE' ? (await pull(owner, repo, number).catch(() => null))?.autoMerge : null;
			return json({ payload, autoMerge: autoMerge ?? null });
		}
		return json({ payload, ...(reviewed ? saveReview(repo, number, reviewed.head, payload) : await postReviewPayload(owner, repo, number, payload)) });
	} catch (err) {
		return failed(err);
	}
};
