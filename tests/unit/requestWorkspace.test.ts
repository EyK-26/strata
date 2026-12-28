import { describe, expect, test } from 'bun:test';

import { HttpError } from '#core/errors/http';
import { errorResponse } from '#core/http/response';
import { DEFAULT_WORKSPACE, resolveHostWorkspace } from '#core/workspace/requestWorkspace';
import { currentWorkspace, type WorkspaceContext } from '#core/workspace/workspaceContext';

import {
	hostWorkspaceMiddleware,
	type HostWorkspaceOptions,
} from '../helpers/hostWorkspaceMiddleware';

function options(overrides: Partial<HostWorkspaceOptions> = {}): HostWorkspaceOptions {
	return {
		production: false,
		allowDevHeaders: false,
		resolveWorkspace: async (id) => (id === 1 ? DEFAULT_WORKSPACE : null),
		...overrides,
	};
}

async function run(
	configuration: HostWorkspaceOptions,
	headers: Record<string, string> = {},
): Promise<{ workspace: WorkspaceContext | null; response: Response }> {
	let workspace: WorkspaceContext | null = null;

	const request = new Request('http://example.test/tasks', { headers });

	let response: Response;

	try {
		response = await hostWorkspaceMiddleware(configuration)(request, async () => {
			workspace = currentWorkspace();

			return Response.json({ ok: true });
		});
	} catch (error) {
		if (!(error instanceof HttpError)) {
			throw error;
		}

		response = errorResponse(error);
	}

	return { workspace, response };
}

test('a public host whose configured workspace vanished is denied before the handler', async () => {
	const configuration = options();

	await expect(
		resolveHostWorkspace(
			new Request('http://example.test'),
			configuration,
			configuration.resolveWorkspace,
			async () => 8,
		),
	).rejects.toThrow('Workspace not found.');
	expect(currentWorkspace()).toBeNull();
});

test('a missing default workspace names the command that creates it', async () => {
	await expect(
		resolveHostWorkspace(new Request('http://example.test'), options(), async () => null),
	).rejects.toThrow(
		'Default workspace is unavailable. Run bun strata migrate locally or bun strata migrate --test for the test database.',
	);
});

test('production without a public host resolver selects no workspace', async () => {
	const resolutions: number[] = [];

	const result = await run(
		options({
			production: true,
			allowDevHeaders: true,
			resolveWorkspace: async (id) => {
				resolutions.push(id);

				return { id, slug: 'x' };
			},
		}),
		{ 'x-workspace-id': '7' },
	);

	expect(result.response.status).toBe(403);
	expect(result.workspace).toBeNull();
	expect(resolutions).toEqual([]);
});

describe('workspace selection by host and development header', () => {
	test('default workspace contains only identity and headers cannot change it', async () => {
		expect(DEFAULT_WORKSPACE).toEqual({ id: 1, slug: 'default' });
		const result = await run(options(), { 'x-workspace-id': '999', 'x-workspace-plan': 'paid' });

		expect(result.workspace).toEqual(DEFAULT_WORKSPACE);
		expect(result.response.status).toBe(200);
		expect(result.response.headers.get('x-workspace-id')).toBeNull();
		expect(currentWorkspace()).toBeNull();
	});
	test('an explicit development workspace with no record is denied without a default lookup', async () => {
		const seen: number[] = [];

		const result = await run(
			options({
				allowDevHeaders: true,
				resolveWorkspace: async (id) => {
					seen.push(id);

					return id === DEFAULT_WORKSPACE.id ? DEFAULT_WORKSPACE : null;
				},
			}),
			{ 'x-workspace-id': '7' },
		);

		expect(result.response.status).toBe(403);
		expect(await result.response.json()).toEqual({
			code: 'forbidden',
			error: 'Workspace not found.',
		});
		expect(seen).toEqual([7]);
	});
	test('a malformed development header is refused with 400 instead of selecting the default workspace', async () => {
		const resolutions: number[] = [];

		const configuration = options({
			allowDevHeaders: true,
			resolveWorkspace: async (id) => {
				resolutions.push(id);

				return { id, slug: `workspace-${id}` };
			},
		});

		for (const header of [
			'2abc',
			'-1',
			'0',
			'2,3',
			'1e1',
			'02',
			'0x2',
			'2.0',
			'99999999999999999999',
		]) {
			const refused = await run(configuration, { 'x-workspace-id': header });

			expect(refused.response.status, header).toBe(400);
			expect(await refused.response.json()).toEqual({
				code: 'bad_request',
				error: 'Invalid x-workspace-id header. Expected a positive integer workspace ID.',
			});
			expect(refused.workspace).toBeNull();
		}

		expect(resolutions).toEqual([]);
		expect((await run(configuration, { 'x-workspace-id': ' 2 ' })).workspace?.id).toBe(2);
		expect((await run(configuration, { 'x-workspace-id': '' })).workspace?.id).toBe(1);
		expect((await run(configuration)).workspace?.id).toBe(1);
	});
	test('a header that is not consulted is not validated', async () => {
		expect((await run(options(), { 'x-workspace-id': '2abc' })).workspace?.id).toBe(1);
	});
	for (const [mode, production, allowDevHeaders, host, status, workspace] of [
		['development without headers', false, false, undefined, 200, 1],
		['development with headers', false, true, undefined, 200, 999],
		['production without a host policy', true, true, undefined, 403, null],
		['development with headers and a host policy', false, true, 'other.example.test', 200, 999],
		['development with a host policy', false, false, 'approved.example.test', 200, 7],
		['production with an approved host', true, true, 'approved.example.test', 200, 7],
		['production with an unknown host', true, true, 'other.example.test', 403, null],
	] as const) {
		test(`${mode} selects ${workspace ?? 'no workspace'}`, async () => {
			const result = await run(
				options({
					production,
					allowDevHeaders,
					resolveWorkspace: async (id) => ({ id, slug: `workspace-${id}` }),
					...(host
						? {
								workspaceSelection: {
									resolveWorkspaceId: async () => (host === 'approved.example.test' ? 7 : null),
								},
							}
						: {}),
				}),
				{ 'x-workspace-id': '999', ...(host ? { host } : {}) },
			);

			expect(result.response.status).toBe(status);
			expect(result.workspace?.id ?? null).toBe(workspace);
		});
	}

	test('handler errors propagate to the outer response boundary', async () => {
		await expect(
			hostWorkspaceMiddleware(options())(new Request('http://example.test'), async () => {
				throw new Error('handler failed');
			}),
		).rejects.toThrow('handler failed');
	});
});
