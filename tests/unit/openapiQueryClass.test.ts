import { expect, test } from 'bun:test';

import { buildModuleRoutes } from '#bootstrap/buildModuleRoutes';
import { CORE_ABILITY_CHECKER_TOKEN, CORE_POLICY_GATE_TOKEN } from '#bootstrap/config';
import { getRouteInventory } from '#bootstrap/routePlan';
import { type Context, defineRoutes, get, resource } from '#bootstrap/routes';
import { Policy, PolicyGate } from '#core/auth/policy';
import { defineModel, field } from '#core/database/model';
import { QueryFormRequest } from '#core/http/formRequest';
import { generateOpenApiSpec } from '#core/openapi/generator';
import { renderTypeScriptSdk } from '#core/openapi/sdk';
import { rule } from '#core/validation/rules';

import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

class Search extends QueryFormRequest.rules({
	term: [rule.sometimes(), rule.string(), rule.maxLength(10)],
	limit: [rule.required(), rule.integer({ minimum: 1 })],
	tags: [rule.optional(), rule.array(rule.string())],
	status: [rule.optional(), rule.enum(['open', 'closed'])],
	on: [rule.nullable(), rule.date()],
	free: [],
	short: [rule.minLength(3)],
	code: [rule.optional(), rule.pattern(/a/), rule.maxLength(5)],
	page: [rule.integer({ minimum: 1, maximum: 9 })],
}) {}

class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}

class Notes {
	index(_context: Context) {
		return [];
	}
}

test('a query class is documented as the query parameters of its route and SDK method', () => {
	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({ notes: new (class extends Policy {})() }));

	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	const app = buildModuleRoutes(createMockDependencies(container), {
		modules: [
			{
				name: 'application',
				routes: defineRoutes({
					search: get('/search', () => null, { query: Search }),
					notes: resource('/notes', Notes, {
						model: Note,
						only: ['index'],
						query: Search,
						actions: { index: { pagination: true } },
					}),
				}),
			},
		],
	});

	const spec = generateOpenApiSpec(getRouteInventory(app));

	for (const path of ['/api/v1/search', '/api/v1/notes']) {
		const operation = Object(spec.paths[path]?.get);

		const parameters: { name: string; in: string; required?: boolean; schema: unknown }[] =
			operation.parameters;

		const named = Object.fromEntries(parameters.map((entry) => [entry.name, entry]));

		expect(parameters.every((entry) => entry.in === 'query')).toBe(true);
		expect(named.limit?.required).toBe(true);
		expect(named.term?.required).toBeUndefined();
		expect(named.on?.schema).toEqual({ type: 'string', format: 'date' });
		expect(named.free?.schema).toEqual({ type: 'string' });
		expect(named.short?.schema).toEqual({ type: 'string', minLength: 3 });
		expect(named.code?.schema).toEqual({ type: 'string', pattern: 'a', maxLength: 5 });
		// The class says what `page` is, in place of the pagination default.
		expect(parameters.filter((entry) => entry.name === 'page')).toHaveLength(1);
		expect(named.page?.schema).toMatchObject({ maximum: 9 });
		expect(operation.responses['422']).toBeDefined();
	}

	expect(renderTypeScriptSdk(spec, '/api/v1')).toContain(
		'query: { "term"?: string; "limit": number; "tags"?: (string)[]; "status"?: "open" | "closed"; "on"?: string; "free"?: string; "short"?: string; "code"?: string; "page"?: number',
	);
});

test('a query parameter the route documents itself replaces the one of its query class', () => {
	const mine = {
		name: 'term',
		in: 'query',
		description: 'mine',
		schema: { type: 'string' },
	} as const;

	const app = buildModuleRoutes(createMockDependencies(new ServiceContainer()), {
		modules: [
			{
				name: 'application',
				routes: defineRoutes({
					search: get('/search', () => null, {
						query: Search,
						openApi: { parameters: [mine] },
					}),
				}),
			},
		],
	});

	const operation = Object(
		generateOpenApiSpec(getRouteInventory(app)).paths['/api/v1/search']?.get,
	);

	const terms = operation.parameters.filter((entry: { name: string }) => entry.name === 'term');

	expect(terms).toEqual([mine]);
});
