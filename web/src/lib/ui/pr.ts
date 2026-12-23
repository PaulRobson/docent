import { azureName, azurePrUrl, isAzure } from '../azure/ref.js';
import { isLocal, localName } from '../local/ref.js';
import type { PrRef } from '../types.js';
import { githubUrl } from './github.js';

// How a PR is named and linked to, whichever host it's on.

export const hostName = (owner: string) => (isAzure(owner) ? 'Azure DevOps' : 'GitHub');

export const repoName = (owner: string, repo: string) => (isLocal(owner) ? localName(repo) : isAzure(owner) ? azureName(owner, repo) : `${owner}/${repo}`);

export const prName = ({ owner, repo, number }: PrRef) => (isLocal(owner) ? localName(repo) : `${repoName(owner, repo)} #${number}`);

export const prLink = (ref: PrRef) => (isAzure(ref.owner) ? azurePrUrl(ref) : githubUrl(`${ref.owner}/${ref.repo}/pull/${ref.number}`));
