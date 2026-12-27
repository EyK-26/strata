import { describe, expect, test } from 'bun:test';

import {
	indexMorphManyRelation,
	indexMorphToRelation,
	morphMany,
	morphOne,
	morphTo,
} from '#core/database/relationships';
import { defineTable } from '#core/database/table';
import type { TableQuery } from '#core/database/tableQuery';

import { withTables } from '../../helpers/boundTableHarness';
import type { DatabaseConnection } from '../../helpers/databaseConnection';

type Thread = { id: number; title: string };

type Episode = { id: number; title: string };

type Reaction = {
	id: number;
	user_id: number;
	reactable_type: string;
	reactable_id: number;
	kind: string;
};

const reactionTable = defineTable<Reaction, 'id'>({
	name: 'reactions',
	primaryKey: 'id',
	columns: ['id', 'user_id', 'reactable_type', 'reactable_id', 'kind'],
});

const threadTable = defineTable<Thread, 'id'>({
	name: 'forum_threads',
	primaryKey: 'id',
	columns: ['id', 'title'],
});

const threadHasReactions = morphMany<Thread, Reaction, 'id', 'reactable_type', 'reactable_id'>({
	name: 'reactions',
	localKey: 'id',
	morphTypeKey: 'reactable_type',
	morphIdKey: 'reactable_id',
	morphType: 'forum_thread',
});

const reactionMorphTo = morphTo<Reaction, 'reactable_type', 'reactable_id'>({
	name: 'reactable',
	morphTypeKey: 'reactable_type',
	morphIdKey: 'reactable_id',
});

class FakeConnection implements DatabaseConnection {
	readonly calls: Array<{ query: string; params: readonly unknown[] }> = [];
	private readonly responses: unknown[][] = [];

	queue(rows: unknown[]): void {
		this.responses.push(rows);
	}

	async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
		this.calls.push({ query, params: [...params] });

		return (this.responses.shift() ?? []) as T[];
	}
}

describe('morph relation indexing', () => {
	test('indexMorphManyRelation groups children by morph type and id', () => {
		const parents = [
			{ id: 1, title: 'Thread' },
			{ id: 2, title: 'Other' },
		];

		const children = [
			{ id: 10, user_id: 1, reactable_type: 'forum_thread', reactable_id: 1, kind: 'like' },
			{ id: 11, user_id: 2, reactable_type: 'forum_thread', reactable_id: 1, kind: 'like' },
			{ id: 12, user_id: 3, reactable_type: 'forum_thread', reactable_id: 2, kind: 'like' },
			{ id: 13, user_id: 4, reactable_type: 'learn_episode', reactable_id: 1, kind: 'like' },
		];

		const grouped = indexMorphManyRelation(parents, children, threadHasReactions);

		expect(grouped.get(1)).toHaveLength(2);
		expect(grouped.get(2)).toHaveLength(1);
	});

	test('indexMorphManyRelation matches int4 parent ids to int8 morph ids', () => {
		const grouped = indexMorphManyRelation(
			[{ id: 1, title: 'Thread' }],
			[
				{
					id: 10,
					user_id: 1,
					reactable_type: 'forum_thread',
					reactable_id: 1n as unknown as number,
					kind: 'like',
				},
			],
			threadHasReactions,
		);

		expect(grouped.get(1)).toHaveLength(1);
	});

	test('indexMorphToRelation matches children to the parents of their type', () => {
		const threads = new Map<number, Thread>([[1, { id: 1, title: 'Thread' }]]);

		const indexed = indexMorphToRelation(
			[
				{ id: 10, user_id: 1, reactable_type: 'forum_thread', reactable_id: 1, kind: 'like' },
				{ id: 11, user_id: 2, reactable_type: 'forum_thread', reactable_id: 5, kind: 'like' },
			],
			threads,
			reactionMorphTo,
		);

		expect([...indexed]).toEqual([[1, { id: 1, title: 'Thread' }]]);
	});
});

describe('morph relation eager loading', () => {
	test('withMorphMany sends no relation statement for no parents', async () => {
		const connection = new FakeConnection();

		await withTables(
			connection,
			[reactionTable, threadTable] as const,
			async ([reactions, threads]) => {
				expect(
					await threads.clone().withMorphMany('reactions', threadHasReactions, reactions).get(),
				).toEqual([]);
				expect(connection.calls).toHaveLength(1);
			},
		);
	});

	test('withMorphMany attaches reactions on parent query', async () => {
		const connection = new FakeConnection();

		await withTables(
			connection,
			[reactionTable, threadTable] as const,
			async ([reactions, threads]) => {
				connection.queue([{ id: 1, title: 'Thread' }]);
				connection.queue([
					{ id: 10, user_id: 1, reactable_type: 'forum_thread', reactable_id: 1, kind: 'like' },
				]);

				const rows = await threads
					.clone()
					.withMorphMany('reactions', threadHasReactions, reactions)
					.get();

				expect(rows[0]?.reactions).toHaveLength(1);
				expect(connection.calls[1]?.params).toContain('forum_thread');
			},
		);
	});

	test('withMorphOne attaches the first reaction on parent query', async () => {
		const connection = new FakeConnection();

		const relation = morphOne<Thread, Reaction, 'id', 'reactable_type', 'reactable_id'>({
			name: 'featured_reaction',
			localKey: 'id',
			morphTypeKey: 'reactable_type',
			morphIdKey: 'reactable_id',
			morphType: 'forum_thread',
		});

		await withTables(
			connection,
			[reactionTable, threadTable] as const,
			async ([reactions, threads]) => {
				connection.queue([
					{ id: 1, title: 'Thread' },
					{ id: 2, title: 'Other' },
				]);
				connection.queue([
					{ id: 10, user_id: 1, reactable_type: 'forum_thread', reactable_id: 1, kind: 'like' },
					{ id: 11, user_id: 2, reactable_type: 'forum_thread', reactable_id: 1, kind: 'like' },
					{ id: 12, user_id: 3, reactable_type: 'forum_thread', reactable_id: 2, kind: 'like' },
				]);

				const rows = await threads
					.clone()
					.withMorphOne('featured_reaction', relation, reactions)
					.get();

				expect(rows[0]?.featured_reaction).toEqual({
					id: 10,
					user_id: 1,
					reactable_type: 'forum_thread',
					reactable_id: 1,
					kind: 'like',
				});
				expect(rows[1]?.featured_reaction).toMatchObject({ id: 12 });
			},
		);
	});

	test('withMorphTo attaches polymorphic parent', async () => {
		const connection = new FakeConnection();

		const episodeTable = defineTable<Episode, 'id'>({
			name: 'learn_episodes',
			primaryKey: 'id',
			columns: ['id', 'title'],
		});

		await withTables(
			connection,
			[reactionTable, threadTable, episodeTable] as const,
			async ([reactions, threads, episodes]) => {
				const unknown = {
					id: 11,
					user_id: 1,
					reactable_type: 'unknown',
					reactable_id: 1,
					kind: 'like',
				};

				connection.queue([
					{ id: 10, user_id: 1, reactable_type: 'forum_thread', reactable_id: 1, kind: 'like' },
					unknown,
				]);
				connection.queue([{ id: 1, title: 'Thread' }]);

				const rows = await reactions
					.clone()
					.withMorphTo(
						'reactable',
						reactionMorphTo,
						new Map<string, TableQuery<Thread | Episode, 'id'>>([
							['forum_thread', threads],
							['learn_episode', episodes],
						]),
					)
					.get();

				expect(rows[0]?.reactable).toEqual({ id: 1, title: 'Thread' });
				expect(rows[1]).toEqual(unknown);
				expect(connection.calls).toHaveLength(2);
			},
		);
	});
});

test('orphaned and unknown morph rows cannot attach to supplied parents', async () => {
	const orphan: Reaction = {
		id: 1,
		user_id: 1,
		reactable_type: 'forum_thread',
		reactable_id: 99,
		kind: 'like',
	};

	expect(indexMorphManyRelation([{ id: 1, title: 'one' }], [orphan], threadHasReactions)).toEqual(
		new Map([[1, []]]),
	);
	const unknown = { ...orphan, reactable_type: 'unknown' };

	const connection = new FakeConnection();

	await withTables(connection, [reactionTable] as const, async ([reactions]) => {
		const load = () => reactions.clone().withMorphTo('reactable', reactionMorphTo, new Map()).get();

		expect(await load()).toEqual([]);
		connection.queue([unknown]);
		expect(await load()).toEqual([unknown]);
		expect(connection.calls).toHaveLength(2);
	});
});
