import type { PrRef } from '../types.js';

// An Azure DevOps PR as a ref like any other: its owner is
// `_azure.<organization>.<project>`, which can't be a GitHub owner as
// GitHub names have no underscore. Characters a ref can't hold are written
// as their UTF-8 bytes, `_20` for a space, so a project or repo name can
// have any.

const PREFIX = '_azure.';
const HOST = 'dev.azure.com';

export const isAzure = (owner: string) => owner.startsWith(PREFIX);

const encode = (name: string) =>
	[...new TextEncoder().encode(name)]
		.map((b) => (/[A-Za-z0-9.-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `_${b.toString(16).padStart(2, '0')}`))
		.join('');

const decode = (text: string) =>
	text.replace(/(?:_[0-9a-f]{2})+/gi, (run) =>
		new TextDecoder().decode(
			new Uint8Array(
				run
					.slice(1)
					.split('_')
					.map((hex) => parseInt(hex, 16))
			)
		)
	);

export interface AzureRepo {
	org: string;
	project: string;
	repo: string;
}

export function azureRepo(owner: string, repo: string): AzureRepo {
	const [, org, project] = owner.match(/^_azure\.([A-Za-z0-9-]+)\.(.+)$/) ?? [];
	const names = { org: org ?? '', project: decode(project ?? ''), repo: decode(repo) };
	if (Object.values(names).some((name) => !name || name === '.' || name === '..')) throw new Error(`${owner}/${repo} isn't an Azure DevOps repo.`);
	return names;
}

// How the repo is named where a GitHub one is `owner/repo`. A project's
// default repo has the project's name, given once.
export function azureName(owner: string, repo: string): string {
	const names = azureRepo(owner, repo);
	return names.project === names.repo ? `${names.org}/${names.repo}` : `${names.org}/${names.project}/${names.repo}`;
}

export function azureRepoUrl(owner: string, repo: string): string {
	const names = azureRepo(owner, repo);
	return `https://${HOST}/${names.org}/${encodeURIComponent(names.project)}/_git/${encodeURIComponent(names.repo)}`;
}

export const azurePrUrl = ({ owner, repo, number }: PrRef) => `${azureRepoUrl(owner, repo)}/pullrequest/${number}`;

// A PR from its link, on dev.azure.com or an organization's older
// visualstudio.com address. A link to a project's default repo can leave
// the project out.
export function parseAzureUrl(input: string): PrRef | null {
	let url: URL;
	try {
		url = new URL(/^https?:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
	} catch {
		return null;
	}
	const path = url.pathname.split('/').filter(Boolean);
	const legacy = url.hostname.match(/^([a-z0-9-]+)\.visualstudio\.com$/i)?.[1];
	if (!legacy && url.hostname !== HOST) return null;
	const org = legacy ?? path.shift();
	if (legacy && path[0]?.toLowerCase() === 'defaultcollection') path.shift();
	const project = path[0]?.toLowerCase() === '_git' ? path[1] : path.shift();
	const [git, repo, pullrequest, number] = path;
	if (!org || !/^[A-Za-z0-9-]+$/.test(org) || !project || !repo || git?.toLowerCase() !== '_git') return null;
	if (pullrequest?.toLowerCase() !== 'pullrequest' || !/^\d+$/.test(number ?? '')) return null;
	try {
		return { owner: `${PREFIX}${org}.${encode(decodeURIComponent(project))}`, repo: encode(decodeURIComponent(repo)), number };
	} catch {
		return null;
	}
}
