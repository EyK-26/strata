/** What the compiler accepts from `useForm`, `route` and a page's data. */
import { route, useForm } from '@getstrata/framework/react';

import { view } from '../../../src/bootstrap/routes';

import Index from './resources/js/pages/projects/index';

export function Forms() {
	const form = useForm('projects.update', { name: '', cover: null }, { params: { project: 1 } });

	form.set('cover', new File([], 'a.txt'));
	form.set('name', 'x');
	form.setError('form', 'x');
	form.field('cover');
	route('projects.edit', { project: 1 });

	// @ts-expect-error The route has no such field.
	form.field('title');
	// @ts-expect-error A file field holds a file or nothing.
	form.set('cover', 'a.txt');
	// @ts-expect-error No route has this name.
	useForm('projects.publish', {});
	// @ts-expect-error A route that only reads takes no form.
	useForm('projects.index', {});
	// @ts-expect-error Every field of the input has an initial value.
	useForm('projects.store', {});
	// @ts-expect-error The path needs its parameter.
	useForm('projects.destroy', {});
}

export function ResourceForms() {
	useForm('admin.notes.store', { body: '' }).field('body');
	useForm('admin.notes.destroy', {}, { params: { id: 1 } });
	useForm('admin.notes.pin', {}, { params: { id: 1 } });
	// @ts-expect-error The resource declares no update.
	useForm('admin.notes.update', {}, { params: { id: 1 } });
	// @ts-expect-error `index` only reads.
	useForm('admin.notes.index', {});
	// @ts-expect-error The store input has a body.
	useForm('admin.notes.store', {});
}

export function views() {
	const row = { id: 1, name: 'one', password_hash: 'x' };

	void view(Index, { projects: [{ id: 1, name: 'one' }] });
	// @ts-expect-error A row holds more than the page declares, at any depth.
	void view(Index, { projects: [row] });
	// @ts-expect-error The page needs its projects.
	void view(Index, {});
}

export function Handle() {
	const form = useForm('projects.store', { name: '' });

	// @ts-expect-error What `<Form>` reads is no part of the handle.
	void form.target;
}

type Shape = { kind: 'circle'; radius: number } | { kind: 'square'; side: number };

export function exactness() {
	const row = { id: 1, name: 'one', password_hash: 'x' };

	const Shapes = (_props: {
		shapes: Shape[];
		pair: [string, string];
		owner: { id: number } | null;
	}) => null;

	// Each arm of a union keeps its own keys.
	void view(Shapes, {
		shapes: [
			{ kind: 'circle', radius: 1 },
			{ kind: 'square', side: 2 },
		],
		pair: ['a', 'b'],
		owner: null,
	});

	// A property that infers wider than declared does not switch the check off.
	// @ts-expect-error A row holds more than the page declares, beside a tuple too.
	void view(Shapes, { shapes: [], pair: ['a', 'b'], owner: row });
	void view(
		Shapes,
		// @ts-expect-error No arm of the union has this key.
		{ shapes: [{ kind: 'circle', radius: 1, x: 1 }], pair: ['a', 'b'], owner: null },
	);
}

export function open() {
	const Open = (_props: { meta: unknown; bag: Record<string, unknown>; list: unknown[] }) => null;

	const Bare = (_props: Record<never, never>) => null;

	void view(Open, { meta: { a: 1 }, bag: { b: { c: 2 } }, list: [{ d: 3 }] });
	// @ts-expect-error A page that declares nothing is given nothing.
	void view(Bare, { secret: 1 });
}
