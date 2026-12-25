/** A model listener runs in the workspace of the change, not the one its commit ran in. */
import { expect, test } from 'bun:test';

import type {
	AfterCommitModelContext,
	AfterCommitModelRegistration,
} from '@getstrata/core/database/definitions';
import { defineModel, field } from '@getstrata/core/database/model';
import { currentTenant, runWithTenant } from '@getstrata/core/tenant/tenantContext';

import { defineModelListener } from '../../../src/bootstrap/listeners';

class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}

test.each([undefined, 7])('a change made in workspace %p is heard there', async (changedIn) => {
	const heard: (number | undefined)[] = [];

	const [declaration] = defineModelListener(Note, 'created', () => {
		heard.push(currentTenant()?.id);
	}).services;

	if (declaration?.kind !== 'factory') {
		throw new Error('A model listener is declared by a factory.');
	}

	const handler = (await declaration.create()) as AfterCommitModelRegistration<{ id: number }>;

	let commit: (() => void | Promise<void>) | undefined;

	const register = () =>
		handler.register(
			{ id: 1 },
			(work) => {
				commit = work;
			},
			() => ({ execution: { signal: new AbortController().signal } }) as AfterCommitModelContext,
		);

	await (changedIn ? runWithTenant({ id: changedIn, slug: 'here' }, register) : register());
	await runWithTenant({ id: 99, slug: 'other' }, async () => commit?.());

	expect(heard).toEqual([changedIn]);
});
