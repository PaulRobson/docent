<script lang="ts">
	import { shortDate, plural } from '$lib/ui/format';
	import Dialog from '$lib/ui/Dialog.svelte';
	import Disclosure from '$lib/ui/Disclosure.svelte';
	import Segmented from '$lib/ui/Segmented.svelte';
	import EditableText from '$lib/ui/EditableText.svelte';
	import FilePath from '$lib/ui/FilePath.svelte';
	import FindingLines from '$lib/features/posting/FindingLines.svelte';
	import Spinner from '$lib/ui/Spinner.svelte';
	import { describeLines } from '$lib/features/posting/post.svelte';
	import { useSession } from '$lib/session/session.svelte';
	import type { AutoMerge, ReviewComment, ReviewEvent, ReviewPayload } from '$lib/types';
	import { isAzure } from '$lib/azure/ref';
	import { localName } from '$lib/local/ref';
	import { prName } from '$lib/ui/pr';

	// The last look before posting: the review laid out the way the author
	// will see it on the PR, the review's own text first and the comments on
	// lines beneath it, every piece reworded in place.
	const session = useSession();
	const post = session.post;
	const draft = $derived(post.draft);
	// A done round is shown as it finished, until it's reopened.
	const done = $derived(!!session.record.completedAt);
	const readOnly = $derived(!!draft?.posted || done);

	const EVENTS: { event: ReviewEvent; label: string; verb: string }[] = [
		{ event: 'COMMENT', label: 'Comment', verb: 'commented' },
		{ event: 'APPROVE', label: 'Approve', verb: 'approved these changes' },
		{ event: 'REQUEST_CHANGES', label: 'Request changes', verb: 'requested changes' }
	];
	const event = $derived(EVENTS.find((e) => e.event === draft?.event) ?? EVENTS[0]);
	const isOwnPr = $derived(post.ownPr);
	const local = session.local;
	const azure = isAzure(session.ref.owner);
	// What an outcome does on Azure DevOps, which has votes instead.
	const VOTES: Record<ReviewEvent, string> = {
		COMMENT: 'Your vote stays as it is.',
		APPROVE: 'Your vote is set to Approved.',
		REQUEST_CHANGES: 'Your vote is set to Waiting for author.'
	};
	// What goes out: on your own PR, GitHub takes only a comment.
	const sent = $derived(isOwnPr ? EVENTS[0] : event);

	$effect(() => post.loadPeople());

	const inline = $derived(draft?.comments.filter((c) => post.isInline(c)) ?? []);
	const inBody = $derived(draft?.comments.filter((c) => !post.isInline(c)) ?? []);
	const counts = $derived({
		yours: post.candidates.filter((c) => c.source === 'yours').length,
		panel: post.candidates.filter((c) => c.source !== 'yours').length
	});
	const byId = $derived(new Map(post.candidates.map((c) => [c.item.id, c.item])));

	let editing = $state<Record<string, boolean>>({});
	let confirming = $state<{ payload: ReviewPayload; autoMerge: AutoMerge | null } | null>(null);
	// A review left pending goes without an outcome, chosen on GitHub.
	const confirmingPending = $derived(!!confirming && !confirming.payload.event);

	// Approving can be what a PR with auto-merge on is waiting for: it then
	// merges once its other requirements are met, with no one looking again.
	const METHODS: Record<AutoMerge['method'], string> = { merge: 'merge', squash: 'squash and merge', rebase: 'rebase and merge' };
	const autoMergeNote = (a: AutoMerge) =>
		`${azure ? 'Auto-complete' : 'Auto-merge'} is on for this PR (turned on${a.by ? ` by ${a.by}` : ''} to ${METHODS[a.method] ?? 'merge'}). Approving may merge it straight away, once its required checks pass.`;
	const approvingAutoMerge = $derived(!isOwnPr && draft?.event === 'APPROVE' ? (post.people?.autoMerge ?? null) : null);

	// What's changed in Wrap up since the review was prepared, in words.
	const staleChange = $derived.by(() => {
		if (!draft) return '';
		const now = post.candidates.map((c) => c.item.id);
		const added = now.filter((id) => !draft.basedOn.includes(id)).length;
		const dropped = draft.basedOn.filter((id) => !now.includes(id)).length;
		const parts = [
			added && `${added} more ${added === 1 ? 'comment or finding has' : 'comments or findings have'} been kept`,
			dropped && `${plural(dropped, 'comment or finding is', 'comments or findings are')} no longer kept`
		].filter(Boolean);
		return parts.join(' and ') || 'what’s kept in Wrap up has changed';
	});
	let posting = $state(false);
	let postError = $state<string | null>(null);

	// What will go out: comments on lines, comments in the review's text, and
	// the review's own words.
	function tally(onLines: number, inText: number, summary: boolean) {
		const parts = [onLines > 0 && `${plural(onLines, 'comment')} on lines`, inText > 0 && `${inText} in the review’s text`, summary && 'a review body'].filter(
			(p): p is string => !!p
		);
		if (!parts.length) return local ? 'nothing to save yet' : 'nothing to post yet';
		return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
	}
	const hasSummary = $derived(!!draft?.summary.trim() && !draft.summaryLeftOut);
	const keptInline = $derived(inline.filter((c) => c.included).length);
	const keptInBody = $derived(inBody.filter((c) => c.included).length);

	// The review as plain text to paste elsewhere: its body, then each comment
	// by file and lines, without the code it's on.
	function reviewText(): string {
		if (!draft) return '';
		const comments = draft.comments
			.filter((c) => c.included && c.body.trim())
			.map((c) => {
				const where = c.path ? `${c.path}${c.start && c.end ? `, ${describeLines(c.start, c.end)}` : ''}` : 'About the change as a whole';
				return `${where}\n${c.body.trim()}`;
			});
		return [draft.summaryLeftOut ? '' : draft.summary.trim(), ...comments].filter(Boolean).join('\n\n');
	}
	let copied = $state(false);
	function copyReview() {
		navigator.clipboard.writeText(reviewText()).then(() => {
			copied = true;
			setTimeout(() => (copied = false), 1500);
		});
	}

	async function review(pending = false) {
		postError = null;
		try {
			confirming = await post.preview(pending);
		} catch (err) {
			postError = (err as Error).message;
		}
	}

	async function send() {
		posting = true;
		postError = null;
		try {
			await post.post({ pending: confirmingPending });
			confirming = null;
		} catch (err) {
			postError = (err as Error).message;
		} finally {
			posting = false;
		}
	}
</script>

{#snippet editButton(id: string)}
	{#if !readOnly && !editing[id]}
		<button class="icon" aria-label="Edit" title="Edit" onclick={() => (editing[id] = true)}>
			<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
				><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg
			>
		</button>
	{/if}
{/snippet}

<!-- A comment's line, whether it's in the review's body or on its lines. -->
{#snippet commentHead(comment: ReviewComment)}
	<span class="where grow"
		>{#if comment.path}<FilePath path={comment.path} lines={comment.start && comment.end ? describeLines(comment.start, comment.end) : undefined} />{:else}About
			the PR as a whole{/if}</span
	>
	{@render leaveOut(comment)}
	{@render editButton(comment.id)}
{/snippet}

{#snippet commentText(comment: ReviewComment)}
	<EditableText
		bind:editing={editing[comment.id]}
		value={comment.body}
		{readOnly}
		placeholder={local ? 'Empty comments aren’t saved.' : 'Empty comments aren’t posted.'}
		onchange={(body) => post.setComment(comment.id, { body })}
	/>
{/snippet}

{#snippet leaveOut(comment: ReviewComment)}
	{#if !readOnly}
		<button class="link" onclick={() => post.setComment(comment.id, { included: !comment.included })}>
			{comment.included ? 'Leave out' : 'Include'}
		</button>
	{/if}
{/snippet}

<main>
	<div class="head">
		<div>
			<h1>{local ? 'Save' : 'Post'}</h1>
			{#if !readOnly}<p class="lede">
					{local
						? 'A last look at the review before it’s saved to a file. Reword anything first.'
						: 'A last look at the review as it will appear on the PR. Reword anything before it goes out.'}
				</p>{/if}
		</div>
		<div class="head-actions">
			{#if draft && (draft.posted || !done)}
				<button class="btn" title="Copy the review’s text and comments, without the code they’re on" onclick={copyReview}
					>{copied ? 'Copied' : 'Copy review'}</button
				>
			{/if}
			{#if draft && !done && !(post.stale && !readOnly)}
				{#if post.prepareStatus.pending}
					<span class="faint pending"><Spinner size={13} /> Preparing…</span>
				{:else if readOnly}
					<button class="btn" onclick={() => post.startOver()}>Start a new review</button>
				{:else}
					<button class="btn" onclick={() => post.prepare()}>Prepare again</button>
				{/if}
			{/if}
		</div>
	</div>

	{#if post.prepareStatus.error}
		<p class="bad">Couldn’t prepare the review: {post.prepareStatus.error}</p>
	{/if}

	<!-- A review can be finished with nothing posted: your own PR, say, with
	     nothing left to raise. -->
	{#if session.record.completedAt && !draft?.posted}
		<div class="posted" role="status">
			<span class="grow">{local ? 'Done without saving.' : 'Done without posting.'}</span>
			<button class="btn" onclick={() => post.setComplete(false)}>Reopen</button>
		</div>
	{/if}

	{#if !draft}
		{#if !done}
			<section class="prompt">
				<p>
					{#if post.candidates.length}
						Put the {plural(counts.yours, 'comment')} of yours and {counts.panel}
						{counts.panel === 1 ? 'finding' : 'findings'} from the panel you’ve kept into one review. Comments making the same point are merged{local
							? ''
							: ', and anything already said on the PR is set aside'}.
					{:else}
						Nothing is kept in Wrap up. You can still prepare a review to approve, or to {local ? 'save' : 'post'} a summary on its own.
					{/if}
				</p>
				<div>
					{#if post.prepareStatus.pending}
						<span class="faint pending"><Spinner size={13} /> Preparing…</span>
					{:else}
						<button class="btn primary big" onclick={() => post.prepare()}>Prepare the review</button>
						{#if !session.record.completedAt}
							<button
								class="btn big"
								title={local ? 'Finish this review without saving it to a file' : `Finish this review without posting a review to ${session.host}`}
								onclick={() => post.setComplete(true)}>{local ? 'Done without saving' : 'Done without posting'}</button
							>
						{/if}
					{/if}
				</div>
			</section>
		{/if}
	{:else}
		{#if draft.posted}
			<div class="posted" role="status">
				<span class="grow">
					{#if draft.posted.pending}
						Left pending on GitHub {shortDate(draft.posted.at, { time: true })}. Add to it and submit it there.
					{:else if local}
						Saved {shortDate(draft.posted.at, { time: true })} to <span class="saved-path">{draft.posted.url}</span>
					{:else}
						Posted {shortDate(draft.posted.at, { time: true })}.
					{/if}
				</span>
				{#if !local}<a href={draft.posted.url} target="_blank" rel="noreferrer">View on {session.host}</a>{/if}
				<!-- Posting is the end of a round. One left pending is done once
				     it's submitted on GitHub, which only you can say. -->
				{#if !session.record.completedAt}
					<button class="btn primary" onclick={() => post.setComplete(true)}>Mark done</button>
				{/if}
			</div>
		{:else if post.stale && !done}
			<div class="stale" role="status">
				<div class="grow">
					<strong>This review is out of date.</strong>
					Since it was prepared, {staleChange}. Preparing it again takes that into account, and replaces this draft, including any edits you’ve made to it.
				</div>
				{#if post.prepareStatus.pending}
					<span class="faint pending"><Spinner size={13} /> Preparing…</span>
				{:else}
					<button class="btn primary" onclick={() => post.prepare()}>Prepare again</button>
				{/if}
			</div>
		{/if}

		<!-- A round done without posting has nothing more to show until it's reopened. -->
		{#if draft.posted || !done}
			<div class="review">
				<section class="card">
					<header>
						<span class="viewer">{post.people?.viewer ?? 'You'}</span>
						<span class="grow faint">{sent.verb}</span>
						{#if !readOnly && draft.summary.trim()}
							<button class="link" onclick={() => post.change((d) => ({ ...d, summaryLeftOut: !d.summaryLeftOut }))}>
								{draft.summaryLeftOut ? 'Include' : 'Leave out'}
							</button>
						{/if}
						{@render editButton('summary')}
					</header>
					<div class="card-body">
						<div class="summary" class:out={draft.summaryLeftOut}>
							<EditableText
								bind:editing={editing.summary}
								value={draft.summary}
								{readOnly}
								placeholder="No review body. Add one to say something about the PR overall."
								onchange={(summary) => post.change((d) => ({ ...d, summary }))}
							/>
						</div>
						{#each inBody as comment (comment.id)}
							<div class="in-body" class:out={!comment.included}>
								<div class="row-head">{@render commentHead(comment)}</div>
								{@render commentText(comment)}
							</div>
						{/each}
					</div>
				</section>

				{#if inline.length}
					<div class="thread">
						{#each inline as comment (comment.id)}
							<article class="card" class:out={!comment.included}>
								<header>{@render commentHead(comment)}</header>
								{#if comment.path && comment.start && comment.end}
									<div class="lines"><FindingLines mark={{ path: comment.path, start: comment.start, end: comment.end }} /></div>
								{/if}
								<div class="card-body">{@render commentText(comment)}</div>
							</article>
						{/each}
					</div>
				{/if}
			</div>

			{#if draft.dropped.length}
				<section>
					<Disclosure bind:open={post.showDropped} look="heading" label="Already said on the PR" count={draft.dropped.length} />
					{#if post.showDropped}
						<ul class="dropped">
							{#each draft.dropped as dropped, i (i)}
								<li>
									{#each dropped.from as id (id)}
										{@const item = byId.get(id)}
										{#if item}<div class="said"><EditableText value={item.body} readOnly placeholder="" onchange={() => {}} /></div>{/if}
									{/each}
									<span class="faint">{dropped.reason}</span>
									{#if !readOnly}<button class="link" onclick={() => post.restoreDropped(i)}>Include anyway</button>{/if}
								</li>
							{/each}
						</ul>
					{/if}
				</section>
			{/if}

			{#if !readOnly}
				<section class="send">
					<Segmented
						label="Outcome"
						value={draft.event}
						onchange={(event) => post.change((d) => ({ ...d, event }))}
						options={EVENTS.map((option) => {
							const unavailable = isOwnPr && option.event !== 'COMMENT';
							return {
								value: option.event,
								label: option.label,
								disabled: unavailable,
								title: unavailable ? 'GitHub doesn’t let you approve or request changes on your own PR.' : undefined
							};
						})}
					/>
					{#if draft.suggested}
						{@const option = EVENTS.find((e) => e.event === draft.suggested?.event)}
						<p class="suggested faint">
							Suggested: {option?.label}{draft.suggested.reason ? ` - ${draft.suggested.reason}` : ''}{isOwnPr && draft.suggested.event !== 'COMMENT'
								? ' (GitHub doesn’t allow that on your own PR, so it’s a comment)'
								: ''}
						</p>
					{/if}
					{#if approvingAutoMerge}
						<p class="auto-merge" role="status">{autoMergeNote(approvingAutoMerge)}</p>
					{/if}
					{#if postError && !confirming}<p class="bad">Couldn’t {local ? 'save' : 'post'} the review: {postError}</p>{/if}
					<div class="actions">
						<span class="faint grow">{tally(keptInline, keptInBody, hasSummary)}</span>
						{#if !session.record.completedAt}
							<button
								class="link"
								title={local ? 'Finish this review without saving it to a file' : `Finish this review without posting a review to ${session.host}`}
								onclick={() => post.setComplete(true)}>{local ? 'Done without saving' : 'Done without posting'}</button
							>
						{/if}
						{#if !local && !azure}
							<button class="btn big" title="Only you see it until you submit it on GitHub" onclick={() => review(true)}>Leave pending</button>
						{/if}
						<button class="btn primary big" onclick={() => review()}>{local ? 'Save to file' : 'Post review'}</button>
					</div>
				</section>
			{/if}
		{/if}
	{/if}
</main>

{#if confirming && draft}
	{@const title = local ? 'Save this review?' : confirmingPending ? 'Leave this review pending?' : 'Post this review?'}
	{@const outcome = EVENTS.find((e) => e.event === confirming?.payload.event)?.label}
	<Dialog label={title} width={520} onclose={() => !posting && (confirming = null)}>
		<h2>{title}</h2>
		<p class="confirm-text">
			{#if local}
				Of {localName(session.ref.repo)}, {session.title}: {outcome}, with {tally(confirming.payload.comments.length, keptInBody, hasSummary)}. It’s saved as a
				Markdown file in Docent’s data folder.
			{:else if confirmingPending}
				To {prName(session.ref)}{#if post.people?.viewer}{' '}as {post.people.viewer}{/if}: a pending review, with {tally(
					confirming.payload.comments.length,
					keptInBody,
					hasSummary
				)}. Only you see it until you submit it on GitHub, where you choose Comment, Approve or Request changes.
			{:else}
				To {prName(session.ref)}{#if post.people?.viewer}{' '}as {post.people.viewer}{/if}: {outcome}, with {tally(
					confirming.payload.comments.length,
					keptInBody,
					hasSummary
				)}. It’s visible to everyone on the PR.{#if azure && confirming.payload.event}{' '}{VOTES[confirming.payload.event]}{/if}
			{/if}
		</p>
		{#if confirming.payload.event === 'APPROVE' && confirming.autoMerge}
			<p class="auto-merge" role="alert">{autoMergeNote(confirming.autoMerge)}</p>
		{/if}
		{#if post.stale}
			<p class="confirm-stale">This review is out of date: since it was prepared, {staleChange}. It will {local ? 'save' : 'post'} as it is now.</p>
		{/if}
		{#if postError}<p class="bad">Couldn’t {local ? 'save' : 'post'} the review: {postError}</p>{/if}
		<div class="actions">
			<button class="btn" disabled={posting} onclick={() => (confirming = null)}>Back</button>
			<button class="btn primary big" disabled={posting} onclick={send}>
				{#if posting}<Spinner size={13} />{/if}
				{local ? 'Save to file' : confirmingPending ? 'Leave pending on GitHub' : `Post to ${session.host}`}
			</button>
		</div>
	</Dialog>
{/if}

<style>
	main {
		max-width: 860px;
		margin: 0 auto;
		padding: 56px 24px 96px;
		display: flex;
		flex-direction: column;
		gap: 28px;
	}
	.head {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 24px;
	}
	h1 {
		margin: 0 0 12px;
		font-family: var(--serif);
		font-size: 38px;
		font-weight: 500;
		letter-spacing: -0.015em;
	}
	.lede,
	.prompt p {
		margin: 0;
		color: var(--muted);
		font-size: 15px;
		line-height: 1.6;
	}
	.prompt {
		display: flex;
		flex-direction: column;
		gap: 16px;
	}
	.prompt > div {
		display: flex;
		align-items: center;
		gap: 10px;
	}
	.head-actions {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-shrink: 0;
	}
	.pending {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13px;
		white-space: nowrap;
	}
	.grow {
		flex-grow: 1;
		min-width: 0;
	}
	.stale {
		display: flex;
		align-items: center;
		gap: 16px;
		padding: 14px 16px;
		border-radius: 12px;
		background: var(--popover);
		box-shadow: 0 0 0 1px var(--popover-line);
		color: var(--muted);
		font-size: 14.5px;
		line-height: 1.55;
	}
	.stale .btn {
		flex-shrink: 0;
		white-space: nowrap;
	}
	.stale strong {
		color: var(--agent-text);
		font-weight: 500;
	}
	.confirm-text,
	.confirm-stale {
		margin: 0;
		color: var(--muted);
		font-size: 14.5px;
		line-height: 1.6;
	}
	.confirm-stale {
		color: var(--agent-text);
	}
	.send .auto-merge,
	.auto-merge {
		margin: 0;
		padding: 10px 14px;
		border-radius: 10px;
		background: var(--popover);
		box-shadow: 0 0 0 1px var(--popover-line);
		color: var(--agent-text);
		font-size: 14px;
		line-height: 1.55;
	}
	.posted {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 12px 16px;
		border-radius: 12px;
		background: var(--done-bg);
		color: var(--done);
		font-size: 14.5px;
	}
	.posted a {
		color: var(--done);
		font-size: 13.5px;
	}
	.saved-path {
		font-family: var(--mono);
		font-size: 13px;
		overflow-wrap: anywhere;
		user-select: text;
	}
	.review {
		display: flex;
		flex-direction: column;
	}
	.card {
		border-radius: 12px;
		overflow: hidden;
		background: var(--surface);
		box-shadow: 0 0 0 1px var(--line-2);
		transition: opacity 0.15s;
	}
	.card header,
	.row-head {
		display: flex;
		align-items: center;
		gap: 10px;
		min-width: 0;
		font-size: 13.5px;
	}
	.card header {
		padding: 8px 10px 8px 16px;
		border-bottom: 1px solid var(--line-2);
		background: var(--surface-2);
	}
	.viewer {
		font-weight: 600;
	}
	.card-body {
		display: flex;
		flex-direction: column;
		gap: 16px;
		padding: 14px 16px 16px;
	}
	.in-body {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding-top: 12px;
		border-top: 1px solid var(--line);
	}
	.summary {
		display: flex;
		flex-direction: column;
		transition: opacity 0.15s;
	}
	.out {
		opacity: 0.4;
	}
	.where {
		font-family: var(--mono);
		font-size: 12px;
		color: var(--faint);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.thread {
		display: flex;
		flex-direction: column;
		gap: 16px;
		margin-left: 22px;
		padding: 18px 0 0 22px;
		border-left: 2px solid var(--line-2);
	}
	.lines :global(.lines) {
		border-radius: 0;
	}
	.lines :global(.path) {
		display: none;
	}
	.link {
		flex-shrink: 0;
		border: 0;
		background: none;
		padding: 0;
		color: var(--faint);
		font: inherit;
		font-size: 12.5px;
		cursor: pointer;
	}
	.link:hover {
		color: var(--text);
	}
	section {
		display: flex;
		flex-direction: column;
	}
	.dropped {
		list-style: none;
		margin: 12px 0 0;
		padding: 0 0 0 24px;
		display: flex;
		flex-direction: column;
		gap: 18px;
		font-size: 13.5px;
	}
	.dropped li {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 6px;
	}
	.said {
		color: var(--muted);
	}
	.send {
		gap: 14px;
		padding: 18px 20px;
		border-radius: 14px;
		background: var(--surface);
		box-shadow: 0 0 0 1px var(--line-2);
	}
	h2 {
		margin: 0;
		font-family: var(--serif);
		font-size: 22px;
		font-weight: 500;
	}
	.send p {
		margin: 0;
		font-size: 14.5px;
		line-height: 1.6;
	}
	.actions {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 12px;
		font-size: 13.5px;
	}
	.suggested {
		margin: 8px 0 0;
		font-size: 13px;
	}
	.big {
		height: 42px;
		padding: 0 18px;
		border-radius: 12px;
		font-size: 14.5px;
	}
	.bad {
		margin: 0;
		color: var(--danger);
		font-size: 14px;
	}
</style>
