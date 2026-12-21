import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { badRequest, bodyOf, failed, forbidden, fromThisApp, validParams } from '$lib/api/http.server.js';
import { pull } from '$lib/github/gh.server.js';
import { buildReviewPayload, postReviewPayload, saveReview, type CommentToPost, type ReviewEvent } from '$lib/features/posting/postReview.server.js';
import { isLocal } from '$lib/local/ref.js';

// With dryRun, returns exactly what would be sent without sending it. With
// pending, the review is left for the reviewer to submit on GitHub. A local
// branch's review is saved to a file instead, and its path given as `url`.
export const POST: RequestHandler = async ({ params: { owner, repo, number }, request, url }) => {
	const body = await bodyOf(request);
	const event = body.event as ReviewEvent | undefined;
	const comments = body.comments as CommentToPost[] | undefined;
	if (!validParams(owner, repo, number) || (event !== 'COMMENT' && event !== 'APPROVE' && event !== 'REQUEST_CHANGES') || !Array.isArray(comments)) {
		return badRequest('invalid review');
	}
	const local = isLocal(owner);
	if (local && !body.dryRun && !fromThisApp(request, url)) return forbidden('A review can only be saved from Docent on this machine.');
	try {
		const summary = typeof body.summary === 'string' ? body.summary : '';
		const payload = await buildReviewPayload(owner, repo, number, body.pending === true && !local ? undefined : event, summary, comments);
		// Approving can set off auto-merge: asked again here, as it may have
		// been turned on since the page loaded.
		if (body.dryRun) {
			const autoMerge = payload.event === 'APPROVE' ? (await pull(owner, repo, number).catch(() => null))?.autoMerge : null;
			return json({ payload, autoMerge: autoMerge ?? null });
		}
		return json({ payload, ...(await (local ? saveReview(repo, number, payload) : postReviewPayload(owner, repo, number, payload))) });
	} catch (err) {
		return failed(err);
	}
};
