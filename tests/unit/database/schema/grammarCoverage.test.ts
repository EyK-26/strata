import { describe, expect, test } from 'bun:test';

import {
	Blueprint,
	compileBlueprint,
	UnsupportedSchemaFeatureError,
} from '@getstrata/core/database/schema';

describe('column types across drivers', () => {
	test('compiles bigInteger and jsonb for every driver', () => {
		const build = () => {
			const blueprint = new Blueprint('events', 'alter');

			blueprint.bigInteger('total');
			blueprint.jsonb('payload');

			return blueprint;
		};

		expect(compileBlueprint('pgsql', build())).toEqual([
			`ALTER TABLE "events"\nADD COLUMN IF NOT EXISTS "total" BIGINT NOT NULL`,
			`ALTER TABLE "events"\nADD COLUMN IF NOT EXISTS "payload" JSONB NOT NULL`,
		]);
		expect(compileBlueprint('mysql', build())).toEqual([
			'ALTER TABLE `events`\nADD COLUMN `total` BIGINT NOT NULL',
			'ALTER TABLE `events`\nADD COLUMN `payload` JSON NOT NULL',
		]);
		expect(compileBlueprint('sqlite', build())).toEqual([
			`ALTER TABLE "events"\nADD COLUMN "total" INTEGER NOT NULL`,
			`ALTER TABLE "events"\nADD COLUMN "payload" TEXT NOT NULL`,
		]);
	});

	test('rejects an unknown column kind at runtime', () => {
		const blueprint = new Blueprint('events', 'alter');
		const column = blueprint.string('weird');

		(column as unknown as { kind: string }).kind = 'geometry';

		expect(() => compileBlueprint('pgsql', blueprint)).toThrow(
			'Unsupported column kind: geometry',
		);
	});
});

describe('index compilation', () => {
	test('derives a default name for unnamed indexes', () => {
		const blueprint = new Blueprint('posts', 'alter');

		blueprint.index(['published', 'created_at']);

		expect(compileBlueprint('pgsql', blueprint)).toEqual([
			`CREATE INDEX IF NOT EXISTS "idx_posts_published_created_at_index" ON "posts"("published", "created_at")`,
		]);
	});

	test('rejects full text indexes on PostgreSQL with a gin hint', () => {
		const blueprint = new Blueprint('posts', 'alter');

		blueprint.fullText('body');

		expect(() => compileBlueprint('pgsql', blueprint)).toThrow(UnsupportedSchemaFeatureError);
		expect(() => compileBlueprint('pgsql', blueprint)).toThrow(/use ginIndex\(\)/);
	});

	test('rejects full text indexes on SQLite', () => {
		const blueprint = new Blueprint('posts', 'alter');

		blueprint.fullText('body');

		expect(() => compileBlueprint('sqlite', blueprint)).toThrow(UnsupportedSchemaFeatureError);
		expect(() => compileBlueprint('sqlite', blueprint)).toThrow(/fullText\(\)/);
	});

	test('emits nothing for an index kind it does not know', () => {
		const blueprint = new Blueprint('posts', 'alter');

		blueprint.indexes.push({ columns: ['body'], kind: 'spatial' as never });

		expect(compileBlueprint('pgsql', blueprint)).toEqual([]);
	});
});

test('rejects an unknown blueprint action at runtime', () => {
	const blueprint = new Blueprint('posts', 'truncate' as never);

	expect(() => compileBlueprint('pgsql', blueprint)).toThrow(
		'Unsupported blueprint action: truncate',
	);
});
