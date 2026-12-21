import { describe, expect, it, vi } from 'vitest';
import { fromThisApp } from './http.server';

// Only the request checks are tested; the panel's modules need Svelte's compiler.
vi.mock('../features/panel/agentReviews.server.js', () => ({ DEFAULT_REVIEWER: '', REVIEWER_RE: /./ }));
vi.mock('./mcpUrl.server.js', () => ({ rememberMcpUrl: () => {} }));

const request = (origin?: string) => new Request('http://localhost:17399/api/local-repo', { method: 'POST', headers: origin ? { origin } : {} });

describe('fromThisApp', () => {
	it("takes the page's own host and port, whichever protocol the server takes itself to be on", () => {
		expect(fromThisApp(request('http://localhost:17399'), new URL('https://localhost:17399/api/local-repo'))).toBe(true);
		expect(fromThisApp(request('http://localhost:17399'), new URL('http://localhost:17399/api/local-repo'))).toBe(true);
		expect(fromThisApp(request('http://[::1]:5173'), new URL('http://[::1]:5173/api/local-repo'))).toBe(true);
	});

	it('takes a default port from each URL’s own protocol', () => {
		expect(fromThisApp(request('http://localhost:443'), new URL('https://localhost/api/local-repo'))).toBe(true);
		expect(fromThisApp(request('http://localhost'), new URL('http://localhost/api/local-repo'))).toBe(true);
		expect(fromThisApp(request('http://localhost'), new URL('https://localhost/api/local-repo'))).toBe(false);
		expect(fromThisApp(request('https://localhost'), new URL('http://localhost/api/local-repo'))).toBe(false);
	});

	it('refuses another host or port, no Origin, and a host that is not this machine', () => {
		expect(fromThisApp(request('http://evil.example'), new URL('https://localhost:17399/api/local-repo'))).toBe(false);
		expect(fromThisApp(request('http://localhost:5173'), new URL('http://localhost:17399/api/local-repo'))).toBe(false);
		expect(fromThisApp(request(), new URL('http://localhost:17399/api/local-repo'))).toBe(false);
		expect(fromThisApp(request('null'), new URL('http://localhost:17399/api/local-repo'))).toBe(false);
		expect(fromThisApp(request('http://evil.example'), new URL('http://evil.example/api/local-repo'))).toBe(false);
	});
});
