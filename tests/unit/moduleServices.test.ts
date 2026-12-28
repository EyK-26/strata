import { expect, test } from 'bun:test';

import { QUEUE_TOKEN } from '#core/contracts/serviceTokens';
import { hasValidSignature } from '#core/http/signedUrl';
import { runWithWorkspace, runWithWorkspaceHost } from '#core/workspace/workspaceContext';

import { LINKS_TOKEN, OUTBOX_TOKEN, URL_TOKEN } from '../../src/bootstrap/applicationTokens';
import { createModuleServices } from '../../src/bootstrap/moduleServices';
import type { LinkSettings } from '../../src/bootstrap/signedLinks';
import { createWorkspaceOrigin } from '../../src/bootstrap/workspaceOrigin';
import { ServiceContainer } from '../../src/core/contracts/container';
import { inlineQueue } from '../helpers/inlineQueue';

import { createMockDependencies } from './testHelpers';

test('module capabilities resolve lazily to the services owned by their application', () => {
	const container = new ServiceContainer();

	const services = createModuleServices(createMockDependencies(container));

	const queue = inlineQueue();

	const outbox = { publish: async () => 'fixture-event-id' };

	expect(Object.isFrozen(services)).toBeTrue();
	container.set(QUEUE_TOKEN, queue);
	expect(services.queue).toBe(queue);
	expect(() => services.outbox).toThrow('application.outbox');
	container.set(OUTBOX_TOKEN, outbox);
	expect(services.outbox).toBe(outbox);
});

/** `url` as a test replaces it, and what the application signs with. */
function linkServices(links: Partial<LinkSettings> = {}) {
	const container = new ServiceContainer();

	container.set(URL_TOKEN, (name: string, params?: Readonly<Record<string, string | number>>) =>
		name === 'files.show' ? `/files/${encodeURIComponent(String(params?.name))}` : '/elsewhere',
	);
	container.set(LINKS_TOKEN, {
		secret: 'link-signing-secret',
		appUrl: 'https://shop.example.test:8443/',
		linkMethod: (name: string) => (name === 'files.show' ? 'GET' : null),
		...links,
	});

	return createModuleServices(createMockDependencies(container));
}

const file = { params: { name: 'a' }, expiresIn: 60 };

const workspace = (id: number) => ({ id, slug: `workspace-${id}` });

test('a signed link is the route under APP_URL, signed with the application key', async () => {
	const { signedUrl } = linkServices();

	const link = await signedUrl('files.show', {
		params: { name: "Q3 r\u00e9sum\u00e9 (final)'.pdf" },
		query: { page: 2 },
		expiresIn: 60,
	});

	expect(link).toStartWith('https://shop.example.test:8443/files/Q3%20r%C3%A9sum%C3%A9%20(final)');
	expect(hasValidSignature(new Request(link), 'link-signing-secret')).toBeTrue();
	expect(hasValidSignature(new Request(link), 'another-secret')).toBeFalse();
});

test('a link is made for a route declared signed', async () => {
	await expect(linkServices().signedUrl('files.index', { expiresIn: 60 })).rejects.toThrow(
		'Route "files.index" is not declared signed: true.',
	);
});

test('a link of a workspace is signed for it and made inside it', async () => {
	const { signedUrl } = linkServices({
		workspaceOrigin: createWorkspaceOrigin('https://shop.example.test:8443/', {
			subdomains: true,
			resolveWorkspaceId: async (host) => Number(/^workspace-(\d+)\./.exec(host)?.[1]) || null,
		}),
	});

	await expect(signedUrl('files.show', file)).rejects.toThrow('inside a workspace');

	const link = (await runWithWorkspace(workspace(3), () =>
		signedUrl('files.show', file),
	)) as string;

	expect(link).toStartWith('https://workspace-3.shop.example.test:8443/files/a?');
	expect(hasValidSignature(link, 'link-signing-secret', { workspace: 3 })).toBeTrue();
	expect(hasValidSignature(link, 'link-signing-secret', { workspace: 4 })).toBeFalse();
	expect(hasValidSignature(link, 'link-signing-secret')).toBeFalse();
});

test("a link leads to the request's host, for work in that request's workspace alone", async () => {
	const { signedUrl } = linkServices({
		workspaceOrigin: createWorkspaceOrigin('https://shop.example.test:8443/'),
	});

	const make = (id: number) =>
		runWithWorkspaceHost(2, 'acme.example.test', () =>
			runWithWorkspace(workspace(id), () => signedUrl('files.show', file)),
		) as Promise<string>;

	expect(new URL(await make(2)).origin).toBe('https://acme.example.test:8443');
	expect(new URL(await make(1)).origin).toBe('https://shop.example.test:8443');
	await expect(make(3)).rejects.toThrow('set workspaces.subdomains');
});

test('url is the absolute form of a route, with its query', async () => {
	const { url } = linkServices();

	expect(await url('files.show', { params: { name: 'a b' }, query: { page: 2, q: '&' } })).toBe(
		'https://shop.example.test:8443/files/a%20b?page=2&q=%26',
	);
	expect(await url('dashboard')).toBe('https://shop.example.test:8443/elsewhere');
	await expect(url('dashboard', { query: { page: Number.NaN } })).rejects.toThrow(
		'URL query "page" needs',
	);
});

test('url leads to the host of the current workspace, and is made inside one', async () => {
	const { url } = linkServices({
		workspaceOrigin: createWorkspaceOrigin('https://shop.example.test:8443/', {
			subdomains: true,
			resolveWorkspaceId: async (host) => Number(/^workspace-(\d+)\./.exec(host)?.[1]) || null,
		}),
	});

	await expect(url('dashboard')).rejects.toThrow('inside a workspace');
	expect(await runWithWorkspace(workspace(3), () => url('dashboard'))).toBe(
		'https://workspace-3.shop.example.test:8443/elsewhere',
	);
});
