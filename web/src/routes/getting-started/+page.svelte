<script lang="ts">
	import { plural } from '$lib/ui/format';
	import SiteHeader from '$lib/ui/SiteHeader.svelte';
	import { readOk } from '$lib/api/client';
	import { checkSetup, setup } from '$lib/features/settings/setup.svelte';
	import { loadModels } from '$lib/features/settings/models.svelte';
	import Spinner from '$lib/ui/Spinner.svelte';
	import Segmented from '$lib/ui/Segmented.svelte';
	import StateMark from '$lib/ui/StateMark.svelte';

	// What Docent needs on this machine, then the optional extras, each
	// checked live.

	const MCP_URL = `${location.origin}/mcp`;
	// How each agent adds Docent's MCP server, for all your projects, and
	// removes an entry left at another address.
	const AGENTS = {
		claude: { name: 'Claude Code', add: `claude mcp add --scope user --transport http docent ${MCP_URL}`, remove: 'claude mcp remove docent' },
		codex: { name: 'Codex', add: `codex mcp add docent --url ${MCP_URL}`, remove: 'codex mcp remove docent' }
	} as const;
	type Agent = keyof typeof AGENTS;
	const check = $derived(setup.current ?? null);
	// The models available right now, by where they run.
	let sources = $state<string[] | null>(null);
	// How many of each optional extra are set up.
	let counts = $state<{ personas: number; externals: number } | null>(null);
	// The one chosen here, else whichever is installed.
	let picked = $state<Agent | null>(null);
	const agent = $derived<Agent>(picked ?? (check && !check.claude.installed && check.codex.installed ? 'codex' : 'claude'));
	const elsewhere = $derived(check?.mcp[agent].elsewhere);
	const command = $derived(elsewhere ? `${AGENTS[agent].remove} && ${AGENTS[agent].add}` : AGENTS[agent].add);
	let checking = $state(false);
	let error = $state<string | null>(null);
	let copied = $state(false);

	// What was last found shows at once; then it's all looked at again.
	async function recheck(fresh = true) {
		if (fresh) checking = true;
		error = null;
		try {
			const [, models] = await Promise.all([checkSetup(fresh), loadModels(fresh)]);
			if (!models) throw new Error('Couldn’t list the models');
			sources = [...new Set(models.options.map((o) => o.source))];
			const [personas, externals] = await Promise.all([
				readOk<{ items: unknown[] }>(await fetch('/api/personas')),
				readOk<{ items: unknown[] }>(await fetch('/api/external-reviewers'))
			]);
			counts = { personas: personas.items.length, externals: externals.items.length };
		} catch (err) {
			error = (err as Error).message;
		} finally {
			checking = false;
		}
	}
	$effect(() => {
		recheck(false).then(() => recheck());
	});

	function copy() {
		navigator.clipboard.writeText(command).then(() => {
			copied = true;
			setTimeout(() => (copied = false), 1500);
		});
	}
</script>

<svelte:head><title>Getting started · Docent</title></svelte:head>

<SiteHeader />

<main>
	<div class="head">
		<h1>Getting started</h1>
		<button class="btn" disabled={checking} onclick={() => recheck()}>
			{#if checking}<Spinner size={13} />{/if} Check again
		</button>
	</div>
	<p class="lede">
		Docent runs on your machine. It reads pull requests and posts your reviews as you, signed in through the GitHub CLI or the Azure CLI, and uses a model you
		choose for the summaries, slices and reviewers. The CLI for where your pull requests are and a model are all it needs. A branch of a local git repo needs
		only the model.
	</p>

	{#if error}
		<p class="bad">Couldn’t reach Docent’s backend: {error}. Is it running (<code>cd web && npm run dev</code>)?</p>
	{/if}

	<ol>
		<li>
			<StateMark state={check?.gh.login ? 'done' : 'todo'} />
			<div class="step">
				<h3>Sign in to the GitHub CLI</h3>
				<p>
					Docent reads each PR and posts your review with <code>gh</code>, so it sees what you can see. It’s needed to review GitHub pull requests, not local
					branches.
				</p>
				{#if !check}
					<p class="status faint">Checking…</p>
				{:else if check.gh.login}
					<p class="status ok">Signed in as {check.gh.login}.</p>
				{:else if check.gh.installed}
					<p class="status">Installed, but not signed in. Run <code>gh auth login</code>.</p>
				{:else}
					<p class="status">
						Not installed. Get it from <a href="https://cli.github.com" target="_blank" rel="noreferrer">cli.github.com</a>, then run
						<code>gh auth login</code>.
					</p>
				{/if}
			</div>
		</li>

		<li>
			<StateMark state={check?.az.user ? 'done' : 'todo'} />
			<div class="step">
				<h3>Sign in to the Azure CLI</h3>
				<p>Only for pull requests on Azure DevOps. Docent reads each PR and posts your review with the account <code>az</code> is signed in with.</p>
				{#if !check}
					<p class="status faint">Checking…</p>
				{:else if check.az.user}
					<p class="status ok">Signed in as {check.az.user}.</p>
				{:else if check.az.installed}
					<p class="status">Installed, but not signed in. Run <code>az login</code>.</p>
				{:else}
					<p class="status">
						Not installed. Get it from <a href="https://learn.microsoft.com/cli/azure/install-azure-cli" target="_blank" rel="noreferrer">Microsoft</a>, then
						run
						<code>az login</code>.
					</p>
				{/if}
			</div>
		</li>

		<li>
			<StateMark state={sources?.length ? 'done' : 'todo'} />
			<div class="step">
				<h3>Have a model available</h3>
				<p>
					Any one will do. <a href="https://code.claude.com" target="_blank" rel="noreferrer">Claude Code</a> or
					<a href="https://developers.openai.com/codex/cli" target="_blank" rel="noreferrer">Codex</a>, installed and signed in, runs its models on your own
					login; or add an OpenAI-compatible provider, such as a local oMLX server or a LiteLLM proxy, in <a href="/settings">Settings</a>. Pick the model from
					the menu on the start page.
				</p>
				{#if !sources}
					<p class="status faint">Checking…</p>
				{:else if sources.length}
					<p class="status ok">Models available from {sources.join(' and ')}.</p>
				{:else}
					<p class="status">No models available yet. Install Claude Code or Codex, or add a provider in <a href="/settings">Settings</a>.</p>
				{/if}
			</div>
		</li>
	</ol>

	<h2 class="caps">Advanced</h2>
	<p class="section-note">None of these is needed to review. They shape who sits on a PR’s review panel.</p>
	<ol>
		<li>
			<StateMark state={check?.mcp.claude.added || check?.mcp.codex.added ? 'done' : 'todo'} />
			<div class="step">
				<h3>Bring your own agent</h3>
				<p>Your own agent can sit on a PR’s review panel beside Docent’s reviewers. Add Docent’s MCP server to it once, for all your projects.</p>
				<div class="agent-box">
					<Segmented
						tabs
						label="Your agent"
						value={agent}
						onchange={(key) => (picked = key)}
						options={(Object.keys(AGENTS) as Agent[]).map((key) => ({ value: key, label: AGENTS[key].name }))}
					>
						{#snippet after(key)}{#if check?.mcp[key].added}<StateMark state="done" size={13} />{/if}{/snippet}
					</Segmented>
					<div class="command">
						<code>{command}</code>
						<button class="icon" aria-label="Copy the command" title="Copy the command" onclick={copy}>
							{#if copied}
								<svg
									width="15"
									height="15"
									viewBox="0 0 24 24"
									fill="none"
									stroke="var(--done)"
									stroke-width="2.4"
									stroke-linecap="round"
									stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg
								>
							{:else}
								<svg
									width="15"
									height="15"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									stroke-width="2"
									stroke-linecap="round"
									stroke-linejoin="round"
									><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg
								>
							{/if}
						</button>
					</div>
					{#if !check}
						<p class="status faint">Checking…</p>
					{:else if check.mcp[agent].added}
						<p class="status ok">Docent’s MCP server is added to {AGENTS[agent].name}.</p>
					{:else if elsewhere}
						<p class="status">Added to {AGENTS[agent].name} at <code>{elsewhere}</code>, which isn’t where Docent runs now. The command above replaces it.</p>
					{:else if check[agent].installed}
						<p class="status">Not added to {AGENTS[agent].name} yet.</p>
					{:else}
						<p class="status">{AGENTS[agent].name} isn’t installed.</p>
					{/if}
					<p>
						Then set a reviewer on the panel to “Connect via MCP”, under Your own agent, and start it. After your usual review, tell your agent the sentence the
						panel shows, and its findings land on the code as you read.
						{#if agent === 'claude'}
							In Claude Code, <code>/mcp__docent__review owner/repo#123</code> also asks it to review a PR, and
							<code>/mcp__docent__submit owner/repo#123</code> sends a review it has already done.
						{/if}
					</p>
				</div>
				<p class="faint small">Other MCP agents can connect to <code>{MCP_URL}</code>.</p>
			</div>
		</li>

		<li>
			<StateMark state={counts?.externals ? 'done' : 'todo'} />
			<div class="step">
				<h3>Add external reviewers</h3>
				<p>
					Your own review tooling - a prompt or a skill - as a reviewer on the panel, run in an unattended Claude Code or Codex session that reads the PR
					through Docent. Add them in <a href="/settings">Settings</a>.
				</p>
				{#if !counts || !check}
					<p class="status faint">Checking…</p>
				{:else if !check.claude.installed && !check.codex.installed}
					<p class="status">They run in Claude Code or Codex, so they need one of those installed.</p>
				{:else if counts.externals}
					<p class="status ok">{counts.externals} set up.</p>
				{:else}
					<p class="status">None yet.</p>
				{/if}
			</div>
		</li>

		<li>
			<StateMark state={counts?.personas ? 'done' : 'todo'} />
			<div class="step">
				<h3>Give Docent’s reviewer personas</h3>
				<p>
					A point of view for Docent’s own reviewer, such as security or tests, so a panel can hold more than one. Auto picks the ones a PR warrants. Write them
					in <a href="/settings">Settings</a>.
				</p>
				{#if !counts}
					<p class="status faint">Checking…</p>
				{:else if counts.personas}
					<p class="status ok">{plural(counts.personas, 'persona')} besides general.</p>
				{:else}
					<p class="status">Only general so far.</p>
				{/if}
			</div>
		</li>
	</ol>
</main>

<style>
	main {
		max-width: 760px;
		margin: 0 auto;
		padding: 32px 24px 96px;
		display: flex;
		flex-direction: column;
		gap: 24px;
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: -8px;
	}
	h1 {
		margin: 0;
		font-family: var(--serif);
		font-size: 38px;
		font-weight: 500;
		letter-spacing: -0.015em;
	}
	.lede {
		margin: 0;
		color: var(--muted);
		font-size: 15px;
		line-height: 1.6;
	}
	ol {
		list-style: none;
		margin: 8px 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	li {
		display: flex;
		gap: 16px;
		padding: 20px 0;
		border-top: 1px solid var(--line);
	}
	li > :global(svg) {
		flex-shrink: 0;
		margin-top: 5px;
	}
	.step {
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	h3 {
		margin: 0;
		font-family: var(--serif);
		font-size: 22px;
		font-weight: 500;
	}
	.caps {
		margin: 24px 0 -14px;
		color: var(--faint);
		font-size: 11.5px;
		font-weight: 600;
		letter-spacing: 0.09em;
		text-transform: uppercase;
	}
	.section-note {
		margin: 0 0 -8px;
		color: var(--faint);
		font-size: 14px;
		line-height: 1.6;
	}
	.step p {
		margin: 0;
		color: var(--muted);
		font-size: 14.5px;
		line-height: 1.6;
	}
	.step a {
		text-underline-offset: 3px;
	}
	.step .status {
		color: var(--text);
		font-size: 14px;
	}
	.step .status.ok {
		color: var(--done);
	}
	.agent-box {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 14px 16px 16px;
		border-radius: 12px;
		background: var(--surface);
		box-shadow: inset 0 0 0 1px var(--line-2);
	}
	.step p.small {
		font-size: 13px;
	}
	.command {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 8px 8px 14px;
		border-radius: 10px;
		background: var(--bg);
		box-shadow: inset 0 0 0 1px var(--line-2);
	}
	.command code {
		flex-grow: 1;
		min-width: 0;
		padding: 0;
		background: none;
		overflow-x: auto;
		white-space: nowrap;
		font-size: 12.5px;
	}
	.bad {
		margin: 0;
		color: var(--danger);
		font-size: 14px;
	}
</style>
