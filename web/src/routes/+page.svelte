<script lang="ts">
	import { goto } from '$app/navigation';
	import GroupHeading from '$lib/features/start/GroupHeading.svelte';
	import SiteHeader from '$lib/ui/SiteHeader.svelte';
	import ReviewRow from '$lib/features/start/ReviewRow.svelte';
	import SetupNotice from '$lib/features/start/SetupNotice.svelte';
	import ThreadsDialog from '$lib/features/start/ThreadsDialog.svelte';
	import { keyOf, StartPage, type Row } from '$lib/features/start/startPage.svelte';
	import Disclosure from '$lib/ui/Disclosure.svelte';
	import Segmented from '$lib/ui/Segmented.svelte';
	import { parsePrUrl, timeAgo } from '$lib/ui/format';
	import InlineText from '$lib/ui/InlineText.svelte';
	import { githubHost, githubUrl } from '$lib/ui/github';
	import MenuSelect from '$lib/ui/MenuSelect.svelte';
	import Spinner from '$lib/ui/Spinner.svelte';
	import { isAzure, parseAzureUrl } from '$lib/azure/ref';
	import { isLocal, localName } from '$lib/local/ref';
	import { prName } from '$lib/ui/pr';
	import type { PrRef } from '$lib/types';

	// Opening a PR by its link or a local branch, and the reviews and PRs
	// you're part of below.
	const page = new StartPage();
	const local = page.local;
	const titleOf = (ref: PrRef, title?: string) => title ?? (isLocal(ref.owner) ? localName(ref.repo) : `#${ref.number}`);

	let url = $state('');
	let formError = $state<string | null>(null);
	let showDone = $state(false);
	let showHidden = $state(false);
	let showDeleted = $state(false);

	function open(e: SubmitEvent) {
		e.preventDefault();
		const ref = parsePrUrl(url, githubHost()) ?? parseAzureUrl(url);
		if (!ref) {
			formError = `Enter a PR link, like ${githubUrl('owner/repo/pull/123')} or https://dev.azure.com/org/project/_git/repo/pullrequest/123`;
			return;
		}
		goto(`/pr/${ref.owner}/${ref.repo}/${ref.number}`);
	}

	async function openLocal(e: SubmitEvent) {
		e.preventDefault();
		const href = await local.open();
		if (href) goto(href);
	}
</script>

<svelte:head><title>Docent</title></svelte:head>

{#if page.threadsOpen}
	{@const pr = page.threadsOpen}
	<ThreadsDialog {pr} title={titleOf(pr, pr.record.title)} onunresolved={(n) => page.setUnresolved(pr, n)} onclose={() => (page.threadsOpen = null)} />
{/if}

<!-- A list in its groups. Each section folds its groups on its own, and a
     dimmed one dims its rows but not their headings. -->
{#snippet groups(list: Row[], section: string, dim = false, quiet = false)}
	{#each page.grouped(list) as group (group.label)}
		{@const key = `${section}:${page.sort}:${group.label}`}
		{#if group.label}
			<GroupHeading
				label={group.label}
				count={group.items.length}
				byRepo={page.sort === 'repo'}
				local={page.isLocalGroup(group.label)}
				azure={group.items.some((pr) => isAzure(pr.owner))}
				folded={page.collapsed.includes(key)}
				ontoggle={() => page.toggleGroup(key)}
			/>
		{/if}
		{#if !group.label || !page.collapsed.includes(key)}
			<ul class:done-list={dim} class="indent-{group.label ? page.sort : 'none'}">
				{#each group.items as pr (keyOf(pr))}<ReviewRow {pr} {page} {quiet} />{/each}
			</ul>
		{/if}
	{/each}
{/snippet}

<SiteHeader />

<div class="page">
	<main>
		{#if page.checked && !page.ready}<SetupNotice {page} />{/if}
		<form onsubmit={open} class:waiting={page.checked && !page.ready}>
			<h1>Review a pull request</h1>
			<p class="faint">Paste a GitHub or Azure DevOps PR link. It’ll be broken into slices you can review one at a time.</p>
			<div class="row">
				<input
					type="url"
					bind:value={url}
					placeholder={githubUrl('owner/repo/pull/123')}
					aria-label="Pull request link"
					aria-invalid={formError ? 'true' : undefined}
					oninput={() => (formError = null)}
					disabled={page.checked && !page.ready}
				/>
				<button class="btn primary big" type="submit" disabled={page.checked && !page.ready}>Open</button>
			</div>
			{#if formError}<p class="error">{formError}</p>{/if}
		</form>

		<form onsubmit={openLocal} class:waiting={page.localWaiting}>
			<h2>Review a local branch</h2>
			<p class="faint">
				A branch of a git repo on this machine, from any host, against its base. Only committed work is reviewed, and the review is saved to a file.
			</p>
			<div class="row">
				<input
					type="text"
					bind:value={local.path}
					placeholder="Path to the repo"
					aria-label="Repo path"
					aria-invalid={local.error ? 'true' : undefined}
					oninput={() => local.typed()}
					onblur={() => local.read({ again: true })}
					onkeydown={(e) => {
						if (e.key !== 'Enter') return;
						e.preventDefault();
						local.read({ again: true });
					}}
					disabled={page.localWaiting}
				/>
			</div>
			{#if local.reading}
				<p class="faint reading"><Spinner size={13} /> Reading the repo…</p>
			{:else if local.repo}
				{@const options = local.repo.branches.map((b) => ({ value: b, label: b }))}
				<div class="row picks">
					<span class="faint">Branch</span>
					<MenuSelect bind:value={local.branch} {options} label="Branch" filter="Filter branches…" />
					<span class="faint">against</span>
					<MenuSelect bind:value={local.base} {options} label="Base" filter="Filter branches…" />
					<button class="btn primary big" type="submit" disabled={page.localWaiting || local.opening || !local.branch || !local.base}>
						{#if local.opening}<Spinner size={13} />{/if} Open
					</button>
				</div>
			{/if}
			{#if local.error}<p class="error">{local.error}</p>{/if}
		</form>

		{#if page.justDeleted}
			{@const d = page.justDeleted}
			<div class="undo" role="status">
				<span class="grow">Deleted your review of “<InlineText text={titleOf(d, d.title)} />”.</span>
				<button class="link" onclick={() => page.restore(d)}>Undo</button>
				<button class="icon" aria-label="Dismiss" title="Dismiss" onclick={() => (page.justDeleted = null)}>
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
						><path d="M6 6l12 12M18 6 6 18" /></svg
					>
				</button>
			</div>
		{/if}
		{#if page.restoreError}<p class="error">{page.restoreError}</p>{/if}

		{#if page.inProgress.length || page.pinned.length || page.active.length || page.mine.length || page.done.length || page.hiddenRows.length}
			<!-- How every list below is grouped. -->
			<div class="list-tools">
				<div class="grouping">
					<span class="faint">Group by</span>
					<Segmented
						small
						label="Group by"
						value={page.sort}
						onchange={(value) => page.setSort(value)}
						options={[
							{ value: 'none', label: 'None' },
							{ value: 'repo', label: 'Repo' },
							{ value: 'author', label: 'Author' }
						]}
					/>
				</div>
			</div>
		{/if}

		<!-- Latest first and never grouped: what you just asked for is at the top. -->
		{#if page.inProgress.length}
			<section aria-labelledby="progress-heading">
				<h2 id="progress-heading" class="caps">In progress</h2>
				<ul>
					{#each page.inProgress as pr (keyOf(pr))}<ReviewRow {pr} {page} />{/each}
				</ul>
			</section>
		{/if}

		{#if page.pinned.length}
			<section aria-labelledby="pinned-heading">
				<h2 id="pinned-heading" class="caps">Pinned</h2>
				{@render groups(page.pinned, 'pinned')}
			</section>
		{/if}

		{#if page.active.length}
			<section aria-labelledby="saved-heading">
				<h2 id="saved-heading" class="caps">Your reviews</h2>
				{@render groups(page.active, 'reviews')}
			</section>
		{/if}

		{#if page.mine.length}
			<section aria-labelledby="mine-heading">
				<h2 id="mine-heading" class="caps">My pull requests</h2>
				{@render groups(page.mine, 'mine')}
			</section>
		{/if}

		{#if page.done.length}
			<section>
				<Disclosure bind:open={showDone} label="Done" count={page.done.length} />
				{#if showDone}{@render groups(page.done, 'complete', true, true)}{/if}
			</section>
		{/if}

		{#if page.hiddenRows.length}
			<section>
				<Disclosure bind:open={showHidden} label="Hidden" count={page.hiddenRows.length} />
				{#if showHidden}{@render groups(page.hiddenRows, 'hidden', true)}{/if}
			</section>
		{/if}

		<!-- Reviews deleted in the last week, kept to be put back. -->
		{#if page.deleted.length}
			<section>
				<Disclosure bind:open={showDeleted} label="Recently deleted" count={page.deleted.length} />
				{#if showDeleted}
					<ul class="deleted">
						{#each page.deleted as d (`${keyOf(d)}@${d.deletedAt}`)}
							<li>
								<span class="text">
									<span class="title"><InlineText text={titleOf(d, d.title)} /></span>
									<span class="faint meta">{prName(d)} · deleted {timeAgo(d.deletedAt, page.now)}</span>
								</span>
								<button class="btn" onclick={() => page.restore(d)}>Restore</button>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		{/if}
	</main>
</div>

<style>
	.grouping {
		display: flex;
		align-items: center;
		gap: 10px;
		font-size: 13px;
	}
	.undo {
		display: flex;
		align-items: center;
		gap: 14px;
		margin-bottom: -24px;
		padding: 12px 14px 12px 18px;
		border-radius: 12px;
		background: var(--surface-2);
		box-shadow: inset 0 0 0 1px var(--line-2);
		font-size: 14px;
	}
	.grow {
		flex-grow: 1;
	}
	.deleted {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.deleted li {
		display: flex;
		align-items: center;
		gap: 16px;
		padding: 16px 0 16px 2px;
		border-top: 1px solid var(--line);
	}
	.deleted .text {
		flex-grow: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 5px;
	}
	.deleted .title {
		font-size: 15px;
		font-weight: 500;
		opacity: 0.7;
	}
	.deleted .meta {
		font-size: 13px;
	}
	.list-tools {
		display: flex;
		justify-content: flex-end;
		margin-bottom: -28px;
	}
	/* A group's rows start where its name does, after the repo's icon or the
	   author's avatar, so the heading reads as a heading. */
	.indent-repo {
		padding-left: 21px;
	}
	.indent-author {
		padding-left: 25px;
	}
	.done-list {
		opacity: 0.7;
	}
	.page {
		position: relative;
		min-height: 100vh;
		padding: 0 24px;
	}
	main {
		max-width: 760px;
		margin: 0 auto;
		padding: calc(18vh - 64px) 0 80px;
		display: flex;
		flex-direction: column;
		gap: 56px;
	}
	/* Nothing to start until what the notice above asks for is set up. */
	form.waiting {
		opacity: 0.4;
	}
	form {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	h1 {
		margin: 0;
		font-family: var(--serif);
		font-weight: 500;
		font-size: 38px;
		letter-spacing: -0.015em;
	}
	form h2 {
		margin: 0;
		font-family: var(--serif);
		font-weight: 500;
		font-size: 26px;
		letter-spacing: -0.01em;
	}
	form p {
		margin: 0 0 8px;
		font-size: 15px;
	}
	.row {
		display: flex;
		gap: 10px;
	}
	.picks {
		flex-wrap: wrap;
		align-items: center;
		font-size: 14px;
	}
	.picks .big {
		margin-left: auto;
	}
	.reading {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 0;
		font-size: 13.5px;
	}
	input {
		flex-grow: 1;
		min-width: 0;
		height: 46px;
		padding: 0 16px;
		border: 0;
		border-radius: 12px;
		background: var(--surface-2);
		box-shadow: inset 0 0 0 1px var(--line-2);
		color: var(--text);
		font: inherit;
		font-size: 15px;
		outline: none;
	}
	input:focus {
		box-shadow: inset 0 0 0 1px var(--you);
	}
	.big {
		height: 46px;
		padding: 0 24px;
		border-radius: 12px;
		font-size: 15px;
	}
	.error {
		margin: 0;
		font-size: 13.5px;
		color: var(--danger);
	}
	.caps {
		margin: 0 0 8px;
		font-size: 11.5px;
		letter-spacing: 0.09em;
		text-transform: uppercase;
		font-weight: 600;
		color: var(--faint);
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
</style>
