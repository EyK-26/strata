import { describe, expect, test } from 'bun:test';

import { createFactory } from '#core/database/factory';

const WidgetFactory = () =>
	createFactory<{ id: number; name: string }>({
		definition() {
			return { id: 1, name: 'Widget' };
		},
	});

describe('Factory', () => {
	test('merges defaults with overrides in make()', () => {
		const factory = WidgetFactory();

		expect(factory.make()).toEqual({ id: 1, name: 'Widget' });
		expect(factory.make({ name: 'Custom' })).toEqual({ id: 1, name: 'Custom' });
	});

	test('create() keeps explicitly assigned ids and omits null ids', async () => {
		const inserted: Array<Partial<{ id?: number | null; name: string }>> = [];

		const PersistFactory = () =>
			createFactory<{ id?: number | null; name: string }>({
				definition() {
					return { id: 0, name: 'Widget' };
				},

				async persist(values: Partial<{ id?: number | null; name: string }>) {
					inserted.push(values);

					return { id: values.id ?? 42, name: values.name ?? 'Widget' };
				},
			});

		const factory = PersistFactory();

		const created = await factory.create({ name: 'Custom' });

		expect(created).toEqual({ id: 0, name: 'Custom' });
		expect(inserted[0]).toEqual({ id: 0, name: 'Custom' });
		expect(await factory.create({ id: null, name: 'NoId' })).toEqual({ id: 42, name: 'NoId' });
		expect(inserted[1]).toEqual({ name: 'NoId' });
		expect(await factory.create({ id: 7, name: 'Kept' })).toEqual({ id: 7, name: 'Kept' });
		expect(inserted[2]).toEqual({ id: 7, name: 'Kept' });
	});

	test('create() omits an undefined id from the persist payload', async () => {
		const inserted: Array<Partial<{ id?: number; name: string }>> = [];

		const NoIdFactory = () =>
			createFactory<{ id?: number; name: string }>({
				definition() {
					return { name: 'Anon' };
				},

				async persist(values: Partial<{ id?: number; name: string }>) {
					inserted.push(values);

					return { id: 1, name: values.name ?? 'Anon' };
				},
			});

		await NoIdFactory().create();
		expect(inserted).toEqual([{ name: 'Anon' }]);
	});

	test('count/state/sequence/for/has compose factory definitions', async () => {
		const inserted: Array<Record<string, unknown>> = [];

		const PostFactory = () =>
			createFactory<{ id?: number; user_id?: number; title: string }>({
				definition() {
					return { id: 0, title: 'Draft' };
				},

				async persist(values: Partial<{ id?: number; user_id?: number; title: string }>) {
					inserted.push(values);

					return {
						id: inserted.length,
						title: values.title ?? 'Draft',
						user_id: values.user_id,
					};
				},
			});

		const AuthorFactory = () =>
			createFactory<{ id?: number; name: string; role: string }>({
				definition() {
					return { id: 0, name: 'Author', role: 'member' };
				},

				async persist(values: Partial<{ id?: number; name: string; role: string }>) {
					return { id: 99, name: values.name ?? 'Author', role: values.role ?? 'member' };
				},
			});

		expect(AuthorFactory().state({ role: 'admin' }).make()).toEqual({
			id: 0,
			name: 'Author',
			role: 'admin',
		});
		expect(
			AuthorFactory()
				.state((record) => ({ name: `${record.name} Jr` }))
				.make(),
		).toEqual({
			id: 0,
			name: 'Author Jr',
			role: 'member',
		});

		const sequenced = AuthorFactory().sequence({ name: 'A' }, (index) => ({
			name: `B${index}`,
		}));

		expect(sequenced.make()).toEqual({ id: 0, name: 'A', role: 'member' });
		expect(sequenced.make()).toEqual({ id: 0, name: 'B1', role: 'member' });

		const counted = AuthorFactory().count(2).make({ role: 'admin' });

		expect(Array.isArray(counted)).toBe(true);
		expect(counted).toHaveLength(2);

		const createdMany = await AuthorFactory().count(2).create();

		expect(Array.isArray(createdMany)).toBe(true);
		expect(createdMany).toHaveLength(2);

		const child = await PostFactory().for({ id: 7 }, 'user_id').create();

		expect(child).toEqual({ id: 1, title: 'Draft', user_id: 7 });

		inserted.length = 0;
		await AuthorFactory().has(PostFactory().count(2), 'user_id').create();
		expect(inserted).toHaveLength(2);
		expect(inserted[0]?.user_id).toBe(99);

		expect(() => AuthorFactory().count(0)).toThrow('positive integer');
		expect(() => AuthorFactory().sequence()).toThrow('at least one');
		expect(() => PostFactory().for({}, 'user_id')).toThrow('parent with an id');
		expect(() => PostFactory().for({ id: null }, 'user_id')).toThrow('parent with an id');

		const made: string[] = [];

		const created: string[] = [];

		AuthorFactory()
			.afterMaking((record) => {
				made.push(record.name);
			})
			.make();
		expect(made).toEqual(['Author']);
		await AuthorFactory()
			.afterCreating((record) => {
				created.push(record.name);
			})
			.create();
		expect(created).toEqual(['Author']);
	});

	test('count() does not mutate the original factory singleton', () => {
		const factory = WidgetFactory();

		expect(factory.count(3).make()).toHaveLength(3);
		expect(factory.make()).toEqual({ id: 1, name: 'Widget' });
	});

	test('create() throws when persist() is not implemented', async () => {
		const MemoryOnlyFactory = () =>
			createFactory<{ id: number; name: string }>({
				definition() {
					return { id: 0, name: 'Widget' };
				},
			});

		await expect(MemoryOnlyFactory().create()).rejects.toThrow(
			'Factory.persist() must be supplied to use create().',
		);
	});
});

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;

	const promise = new Promise<T>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

test('a class instance keeps its private members and each branch keeps its own sequence cursor', async () => {
	type Row = { id?: number; name: string; sequence?: number; parent_id?: number };

	class Behavior {
		#writes: Array<Partial<Row>> = [];

		definition(): Row {
			return { name: 'owned' };
		}

		async persist(values: Partial<Row>): Promise<Row> {
			this.#writes.push(values);

			return { id: 17, name: values.name ?? '', ...values };
		}

		get writes() {
			return this.#writes;
		}
	}

	const behavior = new Behavior();

	const base = createFactory<Row>(behavior).sequence((index) => ({ sequence: index }));

	expect(base.make()).toEqual({ name: 'owned', sequence: 0 });
	const branches = [
		base.count(1),
		base.state({ name: 'state' }),
		base.sequence({ sequence: 99 }),
		base.for({ id: 3 }, 'parent_id'),
		base.afterMaking((record) => {
			record.name = 'callback';
		}),
		base.afterCreating(async () => {}),
		base.has(WidgetFactory(), 'id'),
	];

	for (const [index, branch] of branches.entries()) {
		const made = branch.make();

		const row = Array.isArray(made) ? made[0] : made;

		expect(row?.sequence).toBe(index === 2 ? 99 : 1);
	}

	expect(base.make()).toEqual({ name: 'owned', sequence: 1 });
	expect(await base.state({ name: 'persisted' }).create()).toEqual({
		id: 17,
		name: 'persisted',
		sequence: 2,
	});
	expect(behavior.writes).toEqual([{ name: 'persisted', sequence: 2 }]);
});

test('literal patches and parent ids are snapshotted and merge precedence is deliberate', () => {
	const state = { name: 'state' };

	const sequence = { name: 'sequence' };

	const parent = { id: 5 };

	const base = createFactory({ definition: () => ({ id: 0, name: 'definition', parent_id: 0 }) });

	const branch = base
		.state(state)
		.state((row) => ({ name: `${row.name}-transform` }))
		.sequence(sequence)
		.for(parent, 'parent_id')
		.afterMaking((row) => {
			row.name += '-callback';
		});

	state.name = 'changed';
	sequence.name = 'changed';
	parent.id = 99;
	expect(branch.make({ name: 'override' })).toEqual({
		id: 0,
		name: 'override-callback',
		parent_id: 5,
	});
	expect(branch.make()).toEqual({ id: 0, name: 'sequence-callback', parent_id: 5 });
	expect(base.make()).toEqual({ id: 0, name: 'definition', parent_id: 0 });
	expect(
		base
			.state(state)
			.state((row) => ({ name: `${row.name}-transform` }))
			.make().name,
	).toBe('changed-transform');
	expect(() => base.for({ id: 1 })).toThrow('requires a foreign key or a parent Model');
});

test('for() uses the exact declared foreign key, including a key without an _id suffix', () => {
	const comments = createFactory<{ id: number; body: string; post_id: number; post_slug: string }>({
		definition: () => ({ id: 0, body: 'First', post_id: 0, post_slug: '' }),
	});

	expect(comments.for({ id: 12 }, 'post_id').make()).toEqual({
		id: 0,
		body: 'First',
		post_id: 12,
		post_slug: '',
	});
	expect(comments.for({ id: 'release-notes' }, 'post_slug').make()).toEqual({
		id: 0,
		body: 'First',
		post_id: 0,
		post_slug: 'release-notes',
	});
});

test('has captures the child cursor at registration and each parent forks that snapshot', async () => {
	const inserted: Array<{ sequence?: number; parent_id?: number }> = [];

	const child = createFactory({
		definition: () => ({ sequence: -1, parent_id: 0 }),
		persist: async (row) => {
			inserted.push(row);

			return { sequence: -1, parent_id: 0, ...row };
		},
	}).sequence((index) => ({ sequence: index }));

	child.make();
	const parent = createFactory({
		definition: () => ({ id: 1 }),
		persist: async () => ({ id: 7 }),
	}).has(child.count(2), 'parent_id');

	child.make();
	child.make();
	parent.make();
	expect(inserted).toEqual([]);
	await parent.count(2).create();
	expect(inserted).toEqual([
		{ sequence: 1, parent_id: 7 },
		{ sequence: 2, parent_id: 7 },
		{ sequence: 1, parent_id: 7 },
		{ sequence: 2, parent_id: 7 },
	]);
});

test('child writes start concurrently and parent rejection joins a delayed sibling before skipping afterCreating', async () => {
	const delayed = deferred<void>();

	const started = deferred<void>();

	const original = new Error('first child failed');

	const events: string[] = [];

	const child = (persist: () => Promise<{ id: number; parent_id: number }>) =>
		createFactory({
			definition: () => ({ id: 0, parent_id: 0 }),
			persist,
		});

	const parent = createFactory({
		definition: () => ({ id: 0 }),
		persist: async () => ({ id: 7 }),
	})
		.has(
			child(async () => {
				events.push('early');
				throw original;
			}),
			'parent_id',
		)
		.has(
			child(async () => {
				events.push('delayed-start');
				started.resolve();
				await delayed.promise;
				events.push('delayed-done');

				return { id: 2, parent_id: 7 };
			}),
			'parent_id',
		)
		.afterCreating(() => {
			events.push('afterCreating');
		});

	let settled = false;

	const outcome = parent.create().then(
		() => {
			settled = true;

			return { ok: true as const };
		},
		(error) => {
			settled = true;

			return { ok: false as const, error };
		},
	);

	try {
		await started.promise;
		// Let an early rejection traverse the complete parent promise chain.
		await Bun.sleep(0);
		expect(events).toEqual(['early', 'delayed-start']);
		expect(settled).toBe(false);
	} finally {
		delayed.resolve();
		await outcome;
	}
	const result = await outcome;

	expect(result.ok).toBe(false);

	if (!result.ok) {
		expect(result.error).toBe(original);
	}

	expect(events).toEqual(['early', 'delayed-start', 'delayed-done']);
});

for (const reason of [undefined, null, false, 0, '']) {
	test(`one child failure preserves its exact falsy reason ${String(reason)}`, async () => {
		const child = createFactory({
			definition: () => ({ parent_id: 0 }),
			persist: async () => {
				throw reason;
			},
		});

		const parent = createFactory({
			definition: () => ({ id: 0 }),
			persist: async () => ({ id: 1 }),
		}).has(child, 'parent_id');

		const result = await parent.create().then(
			() => ({ ok: true as const }),
			(error) => ({ ok: false as const, error }),
		);

		expect(result.ok).toBe(false);

		if (!result.ok) {
			expect(result.error).toBe(reason);
		}
	});
}

test('multiple child failures preserve registration order, repeated occurrences and falsy reasons', async () => {
	const delayed = deferred<void>();

	const reasons = [undefined, false, false, 0];

	const children = reasons.map((reason, index) =>
		createFactory({
			definition: () => ({ parent_id: 0 }),
			persist: async () => {
				if (index === 0) {
					await delayed.promise;
				}

				throw reason;
			},
		}),
	);

	let parent = createFactory({
		definition: () => ({ id: 0 }),
		persist: async () => ({ id: 1 }),
	});

	for (const child of children) {
		parent = parent.has(child, 'parent_id');
	}

	const outcome = parent.create().then(
		() => undefined,
		(error) => error,
	);

	delayed.resolve();
	const error = await outcome;

	expect(error).toBeInstanceOf(AggregateError);
	expect((error as AggregateError).errors).toEqual(reasons);
});

test('all child associations are prepared before any write', async () => {
	const writes: string[] = [];

	const child = createFactory({
		definition: () => ({ parent_id: 0 }),
		persist: async () => {
			writes.push('child');

			return { parent_id: 1 };
		},
	});

	const parent = createFactory({
		definition: () => ({ id: 0 }),
		persist: async () => ({ id: 1 }),
	})
		.has(child, 'parent_id')
		.has(child);

	await expect(parent.create()).rejects.toThrow('requires a foreign key or a parent Model');
	expect(writes).toEqual([]);
});

test('afterCreating callbacks are awaited in order and preserve synchronous failures', async () => {
	const callback = deferred<void>();

	const entered = deferred<void>();

	const events: string[] = [];

	const base = createFactory({
		definition: () => ({ id: 0 }),
		persist: async () => ({ id: 1 }),
	});

	const outcome = base
		.afterCreating(async () => {
			events.push('first-start');
			entered.resolve();
			await callback.promise;
			events.push('first-done');
		})
		.afterCreating(() => {
			events.push('second');
		})
		.create();

	await entered.promise;
	expect(events).toEqual(['first-start']);
	callback.resolve();
	await outcome;
	expect(events).toEqual(['first-start', 'first-done', 'second']);
	const original = new Error('making failed');

	const branch = base.afterMaking(() => {
		throw original;
	});

	expect(() => branch.make()).toThrow(original);
	await expect(branch.create()).rejects.toBe(original);
});

test('createFactory keeps selected persistence explicit and isolated', async () => {
	const calls: string[] = [];

	const selected = (owner: string) =>
		createFactory({
			definition: () => ({ id: 0, name: 'Widget' }),
			persist: async (values) => {
				calls.push(owner);

				return { id: 1, name: values.name ?? 'Widget' };
			},
		});

	expect(selected('first').make()).toEqual({ id: 0, name: 'Widget' });
	await selected('first').create();
	await selected('second').create();
	expect(calls).toEqual(['first', 'second']);
	await expect(createFactory({ definition: () => ({ id: 0 }) }).create()).rejects.toThrow(
		'persist',
	);
});

test('makeMany and createMany apply one override per row and preserve ordered lifecycle hooks', async () => {
	const events: string[] = [];

	const factory = createFactory<{ name: string; id: number }>({
		definition: () => ({ name: 'item', id: 0 }),
		async persist(values) {
			events.push(`persist:${values.id}`);

			if (values.id === 5) {
				throw new Error('row rejected');
			}

			return { name: values.name ?? 'item', id: values.id ?? 0 };
		},
	})
		.count(4)
		.sequence({ id: 1 }, { id: 2 })
		.afterMaking((row) => {
			events.push(`made:${row.id}`);
		})
		.afterCreating((row) => {
			events.push(`created:${row.id}`);
		});

	expect(factory.makeMany([{ name: 'one' }, { name: 'two' }])).toEqual([
		{ name: 'one', id: 1 },
		{ name: 'two', id: 2 },
	]);
	expect(events).toEqual(['made:1', 'made:2']);
	events.length = 0;
	const rows = [{ name: 'first' }, { name: 'second' }];

	const pending = factory.createMany(rows);

	rows[1] = { name: 'changed' };
	expect(await pending).toEqual([
		{ name: 'first', id: 1 },
		{ name: 'second', id: 2 },
	]);
	expect(events).toEqual(['made:1', 'persist:1', 'created:1', 'made:2', 'persist:2', 'created:2']);
	events.length = 0;
	expect(await factory.createMany([])).toEqual([]);
	await expect(factory.createMany([{ id: 5 }, { id: 6 }])).rejects.toThrow('row rejected');
	expect(events).toEqual(['made:5', 'persist:5']);
});
