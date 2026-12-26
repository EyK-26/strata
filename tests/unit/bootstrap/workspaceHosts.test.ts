import { expect, test } from 'bun:test';

import { resolveApplicationPublicTenancy } from '../../../src/bootstrap/application/config';
import { createWorkspaceOrigin } from '../../../src/bootstrap/workspaceOrigin';

const slugs = new Map([
	['acme', 2],
	['www', 3],
	['default', 1],
]);

const bySlug = async (slug: string) => slugs.get(slug) ?? null;

function hosts(appUrl: string, mapped?: Readonly<Record<string, number>>) {
	const tenancy = resolveApplicationPublicTenancy(
		appUrl,
		true,
		mapped && { resolveTenantId: async (host) => mapped[host] ?? null },
		bySlug,
	);

	return (host: string) => tenancy?.resolveTenantId(host);
}

test('a subdomain of the APP_URL host names a workspace by its slug', async () => {
	for (const appUrl of ['https://press.example/app', 'http://localhost:3000']) {
		const domain = new URL(appUrl).hostname;

		const resolve = hosts(appUrl);

		expect(await resolve(domain)).toBe(1);
		expect(await resolve(`acme.${domain}`)).toBe(2);

		for (const host of [
			`unknown.${domain}`,
			`acme.www.${domain}`,
			`-acme.${domain}`,
			`ac--me.${domain}`,
			`acme${domain}`,
			'acme.elsewhere.test',
		]) {
			expect(await resolve(host), host).toBeNull();
		}
	}
});

test('a custom domain is asked first, and null falls through to the subdomain', async () => {
	const resolve = hosts('https://press.example', { 'acme.test': 2, 'www.press.example': 2 });

	expect(await resolve('acme.test')).toBe(2);
	expect(await resolve('www.press.example')).toBe(2);
	expect(await resolve('acme.press.example')).toBe(2);
	expect(await resolve('other.test')).toBeNull();
});

test('subdomains need a domain name', () => {
	for (const appUrl of ['http://127.0.0.1:3000', 'http://[::1]:3000']) {
		expect(() => hosts(appUrl)).toThrow('tenants.subdomains needs a domain name in APP_URL');
	}
});

test('outside a request, a link leads to a host that resolves to its workspace', async () => {
	const appUrl = 'https://press.example:8443';

	const custom = (mapped: Readonly<Record<string, number>>) => ({
		resolveTenantId: async (host: string) => mapped[host] ?? null,
	});

	const subdomains = (mapped?: Readonly<Record<string, number>>) =>
		resolveApplicationPublicTenancy(appUrl, true, mapped && custom(mapped), bySlug);

	const origin = async (
		tenancy: Parameters<typeof createWorkspaceOrigin>[1],
		id: number,
		slug = 'acme',
	) => (await createWorkspaceOrigin(appUrl, tenancy)({ id, slug }, undefined)).origin;

	expect(await origin(subdomains(), 2)).toBe('https://acme.press.example:8443');
	// Cookies are one host's: workspace 1 stays where it signs in.
	expect(await origin(subdomains(), 1, 'default')).toBe(appUrl);
	// Unless the application gives that host to another workspace.
	expect(await origin(subdomains({ 'press.example': 3 }), 1, 'default')).toBe(
		'https://default.press.example:8443',
	);
	expect(await origin(undefined, 1)).toBe(appUrl);
	expect(await origin(custom({ 'press.example': 1 }), 1)).toBe(appUrl);

	for (const [tenancy, id] of [
		[undefined, 2],
		[custom({ 'press.example': 1 }), 2],
		[custom({ 'press.example': 2 }), 1],
		[custom({}), 1],
		// The subdomain the slug names is mapped to another workspace.
		[subdomains({ 'acme.press.example': 3 }), 2],
	] as const) {
		await expect(origin(tenancy, id)).rejects.toThrow(`No host is known to serve workspace ${id}`);
	}

	await expect(origin(subdomains(), 4, 'Not A Label')).rejects.toThrow('cannot name a subdomain');
});
