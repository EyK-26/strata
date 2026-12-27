import { expect, test } from 'bun:test';
import { join } from 'node:path';

import type { ApplicationInput } from '../../src/bootstrap/application/definition';
import { KINDS } from '../../src/bootstrap/discovery';

const guide = await Bun.file(join(import.meta.dir, '../../docs/application.md')).text();

/** The names in backticks in the first column of the table with this header. */
function firstColumn(header: string): string[] {
	const start = guide.indexOf(`| ${header} `);

	expect(start).toBeGreaterThan(-1);

	return (guide.slice(start).split('\n\n')[0] ?? '')
		.split('\n')
		.flatMap((row) => [...(row.split('|')[1] ?? '').matchAll(/`([^`]+)`/g)])
		.map((match) => match[1] ?? '');
}

/** Exhaustive by type: a new option of defineApplication has to be listed here. */
const OPTIONS: Record<keyof ApplicationInput<undefined>, true> = {
	name: true,
	language: true,
	frontend: true,
	tenancy: true,
	auth: true,
	routes: true,
	environmentSchema: true,
	mail: true,
	storage: true,
	billing: true,
	webhooks: true,
	health: true,
	http: true,
	throttles: true,
	metrics: true,
	logging: true,
	outbox: true,
	cache: true,
	notifications: true,
	tenants: true,
	runtimeGrants: true,
	register: true,
};

test('the application guide lists the options defineApplication takes', () => {
	expect(firstColumn('Option').sort()).toEqual(Object.keys(OPTIONS).sort());
});

test('the application guide lists every folder that is read', () => {
	const listed = firstColumn('Path');

	for (const { at } of Object.values(KINDS)) {
		expect(listed.some((path) => path === at || path.startsWith(`${at}/`))).toBe(true);
	}
});
