/** A model listener runs in the workspace of the change, not the one its commit ran in. */
import { expect, test } from 'bun:test';

import type {
	AfterCommitModelContext,
	AfterCommitModelRegistration,
} from '#core/database/definitions';
import { defineModel, field } from '#core/database/modelAuthoring';
import { currentWorkspace, runWithWorkspace } from '#core/workspace/workspaceContext';

import { defineModelListener, defineObserver } from '../../../src/bootstrap/listeners';

class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}

test.each([undefined, 7])('a change made in workspace %p is heard there', async (changedIn) => {
	const heard: (number | undefined)[] = [];

	const [declaration] = defineModelListener(Note, 'created', () => {
		heard.push(currentWorkspace()?.id);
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

	await (changedIn ? runWithWorkspace({ id: changedIn, slug: 'here' }, register) : register());
	await runWithWorkspace({ id: 99, slug: 'other' }, async () => commit?.());

	expect(heard).toEqual([changedIn]);
});

test('an observer that names a hook no model has is refused', () => {
	const declare = () =>
		defineObserver(Note, {
			created: () => {},
			// @ts-expect-error No model has this hook.
			craeted: () => {},
		});

	expect(declare).toThrow('Unknown observer hook: craeted. The hooks are creating, created');
});

test('an observer object of a class is checked by the methods of its class', () => {
	class Misspelled {
		created() {}
		craeted() {}
	}

	class Inherited extends Misspelled {}

	class Overriding extends Misspelled {
		override craeted() {}
	}

	for (const observer of [new Misspelled(), new Inherited(), new Overriding()]) {
		expect(() => defineObserver(Note, observer)).toThrow('Unknown observer hook: craeted.');
	}

	class Spelled {
		readonly label = 'kept';
		created() {}
	}

	expect(() => defineObserver(Note, new Spelled())).not.toThrow();
});
