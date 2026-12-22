import type { PrFile } from './github.server.js';

// A diff of many files - the PR's whole diff from GitHub, or one from git -
// as GitHub lists a PR's files: each with its patch from its first hunk on,
// or none for a binary file, and how it changed.

export function filesInDiff(diff: string): PrFile[] {
	return diff.split(/^(?=diff --git )/m).flatMap((section): PrFile[] => {
		const lines = section.replace(/\n$/, '').split('\n');
		const first = lines.findIndex((l) => l.startsWith('@@'));
		const header = first < 0 ? lines : lines.slice(0, first);
		const moved = valueOf(header, 'rename from ');
		// A moved file is named by where it went; a deleted one only on its old side.
		const filename = valueOf(header, 'rename to ') ?? pathIn(header, '+++ b/') ?? pathIn(header, '--- a/') ?? binaryPath(header) ?? samePathIn(header[0]);
		if (!filename) return [];
		const patch = first < 0 ? undefined : lines.slice(first).join('\n');
		const rows = patch?.split('\n') ?? [];
		return [
			{
				filename,
				status: header.some((l) => l.startsWith('new file mode'))
					? 'added'
					: header.some((l) => l.startsWith('deleted file mode'))
						? 'removed'
						: moved
							? 'renamed'
							: 'modified',
				additions: rows.filter((l) => l.startsWith('+')).length,
				deletions: rows.filter((l) => l.startsWith('-')).length,
				...(patch ? { patch } : {}),
				...(moved ? { previous_filename: moved } : {})
			}
		];
	});
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

// Git quotes a path with unusual characters as C does, writing other
// bytes of a name in UTF-8 as octal.
function unquote(path: string): string {
	if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path;
	const encoder = new TextEncoder();
	const bytes = [...path.slice(1, -1).matchAll(/\\([0-7]{3}|[\s\S])|[^\\]+/g)].flatMap(([text, escaped]) =>
		escaped === undefined ? [...encoder.encode(text)] : /^[0-7]{3}$/.test(escaped) ? [parseInt(escaped, 8)] : [ESCAPES[escaped] ?? escaped.charCodeAt(0)]
	);
	return new TextDecoder().decode(new Uint8Array(bytes));
}

function valueOf(header: string[], prefix: string): string | undefined {
	const line = header.find((l) => l.startsWith(prefix));
	return line ? unquote(line.slice(prefix.length)) : undefined;
}

// The path on a "+++ b/..." or "--- a/..." line. Git ends one with spaces in a tab.
function pathIn(header: string[], marker: '+++ b/' | '--- a/'): string | undefined {
	const [sign, side] = marker.split(' ');
	const line = header.find((l) => l.startsWith(marker) || l.startsWith(`${sign} "${side}`));
	const path = line?.slice(sign.length + 1).replace(/\t$/, '');
	return path === undefined ? undefined : unquote(path).slice(side.length);
}

// The path on a "diff --git a/<p> b/<p>" line, for a file whose section has
// no other: added or deleted empty, or only its mode changed. Both sides
// name the same path, which tells where one ends when it has spaces.
function samePathIn(line: string): string | undefined {
	if (!line.startsWith('diff --git ')) return undefined;
	const quoted = line.match(/^diff --git "a\/(.*)" "b\/(.*)"$/);
	if (quoted) return unquote(`"${quoted[2]}"`);
	const sides = line.slice('diff --git '.length);
	const path = sides.slice(2, (sides.length - 1) / 2);
	return sides === `a/${path} b/${path}` && path ? path : undefined;
}

function binaryPath(header: string[]): string | undefined {
	const match = header.find((l) => l.startsWith('Binary files '))?.match(/^Binary files (?:a\/(.+?)|\/dev\/null) and (?:b\/(.+?)|\/dev\/null) differ$/);
	return match?.[2] ?? match?.[1];
}
