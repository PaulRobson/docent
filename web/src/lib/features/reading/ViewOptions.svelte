<script lang="ts">
	import Icon from '$lib/ui/Icon.svelte';
	import { onDismiss } from '$lib/ui/dismiss';
	import { GITHUB_IN_DIFF, useSession } from '$lib/session/session.svelte';

	// How the diffs are shown. Kept in this browser.
	const session = useSession();
	let open = $state(false);
	// Only a round of some of the PR's commits can be shown either way.
	const inRound = $derived(session.files.some((f) => f.rangeLines));
	const GITHUB_LABELS = { hidden: 'Hidden', open: 'Open only', all: 'All' };

	$effect(() => {
		if (!open) return;
		return onDismiss(() => (open = false), '.view');
	});
</script>

<div class="view">
	<button class="btn" aria-haspopup="true" aria-expanded={open} onclick={() => (open = !open)}>
		View
		<Icon name="down" size={14} />
	</button>
	{#if open}
		<div class="menu">
			<label>
				<input type="checkbox" checked={session.hideWhitespace} onchange={(e) => session.setHideWhitespace(e.currentTarget.checked)} />
				<span>Hide whitespace changes</span>
			</label>
			<label>
				<input type="checkbox" checked={session.foldTests} onchange={(e) => session.setFoldTests(e.currentTarget.checked)} />
				<span>
					Fold quiet code
					<small class="faint">Imports, test setup and new test bodies fold, showing what changed inside.</small>
				</span>
			</label>
			{#if !session.local}
				<div class="choice">
					<span class="label">{session.host} threads in the diff</span>
					<div class="switch" role="radiogroup" aria-label="{session.host} threads in the diff">
						{#each GITHUB_IN_DIFF as choice (choice)}
							<button role="radio" aria-checked={session.githubInDiff === choice} onclick={() => session.setGitHubInDiff(choice)}
								>{GITHUB_LABELS[choice]}</button
							>
						{/each}
					</div>
					<small class="faint">They’re gone through on the Overview. Shown here, they’re for reading beside the code.</small>
				</div>
			{/if}
			{#if inRound}
				<div class="choice">
					<span class="label">Round shown as</span>
					<div class="switch" role="radiogroup" aria-label="Round shown as">
						<button role="radio" aria-checked={!session.commitView} onclick={() => session.setCommitView(false)}>PR view</button>
						<button role="radio" aria-checked={session.commitView} onclick={() => session.setCommitView(true)}>Commit view</button>
					</div>
					<small class="faint">
						{session.commitView
							? 'Everything this round’s commits changed, its rework of lines the PR added earlier included.'
							: 'This round’s changes against the base branch.'}
					</small>
				</div>
			{/if}
		</div>
	{/if}
</div>

<style>
	.view {
		position: relative;
	}
	.menu {
		position: absolute;
		z-index: 25;
		top: calc(100% + 6px);
		right: 0;
		width: 300px;
		padding: 8px;
		border-radius: 12px;
		background: var(--surface-2);
		box-shadow:
			0 0 0 1px var(--line-2),
			var(--shadow-menu);
		display: flex;
		flex-direction: column;
	}
	label {
		display: flex;
		align-items: flex-start;
		gap: 10px;
		padding: 9px 8px;
		border-radius: 8px;
		font-size: 14px;
		cursor: pointer;
	}
	label:hover {
		background: var(--wash);
	}
	input {
		margin: 2px 0 0;
		accent-color: var(--text);
	}
	span {
		display: flex;
		flex-direction: column;
		gap: 3px;
	}
	small {
		font-size: 12.5px;
		line-height: 1.4;
	}
	.choice {
		display: flex;
		flex-direction: column;
		gap: 8px;
		margin-top: 4px;
		padding: 10px 8px 6px;
		border-top: 1px solid var(--line-2);
	}
	.label {
		font-size: 14px;
	}
	.switch {
		display: flex;
		padding: 3px;
		border-radius: 8px;
		background: var(--bg);
		box-shadow: inset 0 0 0 1px var(--line-2);
	}
	.switch button {
		flex: 1;
		padding: 5px 8px;
		border: 0;
		border-radius: 6px;
		background: none;
		color: var(--muted);
		font: inherit;
		font-size: 13px;
		cursor: pointer;
	}
	.switch button[aria-checked='true'] {
		background: var(--surface-2);
		box-shadow: inset 0 0 0 1px var(--line-2);
		color: var(--text);
	}
</style>
