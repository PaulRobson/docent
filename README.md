# Docent

A local tool for reviewing large pull requests. Docent breaks a PR into small "slices" — each a handful of related hunks with a short explanation — and walks you through them one at a time, starting from an overview of what the PR does and why. A panel of reviewers reads the PR alongside you, and their findings are pinned on the code as you go.

Everything runs on your machine: GitHub is read through the `gh` CLI and Azure DevOps with the Azure CLI's sign-in, and the summaries and reviews come from the model you choose.

## Requirements

- Node.js 22.13 or later, for its built-in SQLite. On odd-numbered releases such as 25, `npm install` warns that the test tools don't support them, or stops if npm's `engine-strict` is on; an even release such as 24 or 26 avoids that. `web/.nvmrc` picks 24 for nvm and fnm.
- [GitHub CLI](https://cli.github.com/), signed in (`gh auth login`) with access to the repos you want to review, for GitHub PRs. Docent reads PRs and posts your reviews through it, as you. A local branch review doesn't need it.
- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), signed in (`az login`) with an account that can open the repos you want to review, for Azure DevOps PRs. Docent uses its sign-in to read PRs and post your reviews, as you.
- A model, from any of:
  - [Claude Code](https://code.claude.com), installed and signed in. Its models run through `claude -p` on your own login, without your settings or MCP servers.
  - [Codex](https://developers.openai.com/codex/cli), installed and signed in (`codex login`). Its models run through `codex exec` on your own login, in a read-only sandbox without your Codex config. Codex lists some models your plan may not include; a call to one of those says so.
  - OpenAI-compatible providers: a local server such as oMLX or LM Studio, or a hosted proxy such as LiteLLM. Add them on the **Settings** page, with a key if they need one and how many concurrent requests each takes.

  Where a call needs to look beyond the diff — answering your question about a line, or checking a finding against the code — Claude Code and Codex are given Docent's own read-only tools for the PR's code, and nothing else.

The app's **Getting started** page checks each of these for you, and the start page points to it until they're in place.

## Running

```sh
cd web && npm install && npm run dev    # http://localhost:17321
```

Open http://localhost:17321 and paste a GitHub or Azure DevOps PR URL. To run a built copy instead: `npm run build && npm start`, on the same port. Set `DOCENT_PORT` to use another one.

To review PRs on GitHub Enterprise, set `GH_HOST` to its host (for example `GH_HOST=mycompany.ghe.com`) and sign `gh` in to it (`gh auth login --hostname mycompany.ghe.com`). Docent works against one GitHub host at a time.

## Reviewing a PR

A review moves through four steps, shown along the top:

- **Overview** — what the PR does and why, the slices to read, and the review panel to start. What's already been said on the PR shapes the summary, and the reviewers leave out points raised there.
- **Read** — each slice's changes, with notes on the files that need them. Select lines by dragging down their line numbers to **Ask** Docent about them, or to leave a **Comment** to post as written.
- **Wrap up** — confirm or skip the panel's findings, and draft your comments from your threads.
- **Post** — Docent prepares the review: comments making the same point merged, anything already said on the PR set aside, and a suggested outcome. Post it, or leave it pending on GitHub to add to and submit there.

### On Azure DevOps

Paste a PR's link, such as `https://dev.azure.com/org/project/_git/repo/pullrequest/123`. PRs from forks and Azure DevOps Server aren't supported. A review works as it does for GitHub, except:

- Each comment is posted as its own thread, as is the review's text. **Approve** sets your vote to Approved, **Request changes** sets it to Waiting for author, and **Comment** leaves it as it is.
- A review can't be left pending.
- The start page lists the PRs you've opened in Docent, not others you're part of.

## Reviewing a local branch

To review a branch without a PR, use **Review a local branch** on the start page. Enter the repo's folder, then pick the branch and the base to compare it with. The diff starts from where the branch left the base, as a PR's does. The repo can be on any host, such as GitLab, or on none.

Only committed work is reviewed. New commits on the branch show as a next round, as they do for a PR. Docent doesn't post a local review anywhere: the last step saves it as a Markdown file under `reviews/` in the [data folder](#where-data-lives), and the page shows its path.

## The review panel

Each PR has a panel of reviewers, which you can make the default for every PR:

- **Docent's reviewer**, on any model, with a **persona** if you like — a point of view such as security or tests, written on the Settings page. **Auto** picks the personas a PR warrants, alongside the general reviewer.
- **External reviewers** — your own review tooling, a prompt or a skill, run as an unattended Claude Code or Codex session that reads the PR through Docent. Set them up on the Settings page.
- **Your own agent**, connected over MCP (below).

An editor goes over what they find before it's shown: findings making the same point are grouped, and kept ones are checked against the code.

## Bringing your own agent

Docent serves an MCP server at `http://localhost:17321/mcp` (Streamable HTTP, local connections only). Add it once, for all your projects:

```sh
claude mcp add --scope user --transport http docent http://localhost:17321/mcp
codex mcp add docent --url http://localhost:17321/mcp
```

Then set a reviewer on the panel to **Connect via MCP** and start it. After your usual review, tell your agent the sentence the panel shows (it names the PR and the reviewer), and its findings are pinned on the code as you read. In Claude Code, `/mcp__docent__review owner/repo#123` asks it to review a PR, and `/mcp__docent__submit owner/repo#123` sends the findings of a review it has already done.

The agent reads the PR with `get_review_context`, `get_diff`, `read_file`, `list_files`, `search_code` and `get_existing_comments`, and sends findings with `submit_review`, or one at a time with `submit_finding` and then `finish_review`. Any MCP-capable agent can connect to the same address.

## Where data lives

Everything is kept in `web/data`, or wherever `DOCENT_DATA_DIR` points:

- `docent.db` — your reviews: slices, threads, findings and prepared reviews.
- `settings.json` — providers, personas, external reviewers and the default panel. It holds provider keys, so it's written owner-only, and keys never go back to the browser.
- `repos/` — shallow clones of the PRs' code, fetched with your `gh` or `az` login for the read-only tools, holding their file listings and whatever's been read.
- `reviews/`: local branch reviews, saved as Markdown.
