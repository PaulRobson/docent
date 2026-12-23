import { execFile } from 'node:child_process';
import { azureAccount } from '../../azure/client.server.js';
import { lastKnown } from '../../storage/lastKnown.server.js';
import { knownMcpUrl } from '../../api/mcpUrl.server.js';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// What Docent needs on this machine, for the Getting started page: the
// GitHub CLI or the Azure CLI signed in, and optionally Claude Code or Codex with Docent's MCP
// server added, so the reviewer's own agent can send findings.

export interface SetupCheck {
	gh: { installed: boolean; login?: string; name?: string; avatar?: string };
	az: { installed: boolean; user?: string };
	claude: { installed: boolean; version?: string };
	codex: { installed: boolean; version?: string };
	// Docent's MCP server added to each, for all the reviewer's projects.
	mcp: { claude: McpEntry; codex: McpEntry };
}

// Added at this address, or `elsewhere` when an entry named docent points
// at another one - an old port, say - which needs removing before adding.
export interface McpEntry {
	added: boolean;
	elsewhere?: string;
}

const run = (cmd: string, args: string[]) =>
	execFileAsync(cmd, args, { timeout: 10_000, cwd: homedir() }).then(
		({ stdout }) => stdout.trim(),
		() => null
	);

// Both CLIs print the entry's address on a "URL:" line.
function mcpEntry(out: string | null, mcpUrl: string): McpEntry {
	if (!out) return { added: false };
	if (out.includes(mcpUrl)) return { added: true };
	const url = out.match(/^\s*url:\s*(\S+)/im)?.[1];
	return url ? { added: false, elsewhere: url } : { added: false };
}

// What's set up as last checked, checked again behind it. The MCP server's
// address is the one Docent was last reached at.
export const setupCheck = lastKnown('setup', () => checkSetup(knownMcpUrl()));

function parseUser(out: string | null): { login?: string; avatar_url?: string; name?: string | null } {
	try {
		return JSON.parse(out ?? '') ?? {};
	} catch {
		return {};
	}
}

// The MCP server counts as added only at this address, so an entry left
// pointing somewhere else isn't taken for a working one.
export async function checkSetup(mcpUrl: string): Promise<SetupCheck> {
	const [ghVersion, user, az, claudeVersion, codexVersion] = await Promise.all([
		run('gh', ['--version']),
		run('gh', ['api', 'user', '--jq', '{login, avatar_url, name}']),
		azureAccount(),
		run('claude', ['--version']),
		run('codex', ['--version'])
	]);
	const [claudeMcp, codexMcp] = await Promise.all([
		claudeVersion !== null ? run('claude', ['mcp', 'get', 'docent']).then((out) => mcpEntry(out, mcpUrl)) : { added: false },
		codexVersion !== null ? run('codex', ['mcp', 'get', 'docent']).then((out) => mcpEntry(out, mcpUrl)) : { added: false }
	]);
	const { login, avatar_url: avatar, name } = parseUser(user);
	return {
		gh: { installed: ghVersion !== null, login: login || undefined, name: name || undefined, avatar: avatar || undefined },
		az,
		claude: { installed: claudeVersion !== null, version: claudeVersion?.split(' ')[0] },
		codex: { installed: codexVersion !== null, version: codexVersion?.split(' ').at(-1) },
		mcp: { claude: claudeMcp, codex: codexMcp }
	};
}
