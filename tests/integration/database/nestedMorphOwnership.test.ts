import { expect, test } from 'bun:test';

import { service } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { modelObserverEffects } from '#core/database/definitions';
import type { ModelObserver } from '#core/database/definitions';
import { defineModel, field } from '#core/database/model';
import { Schema } from '#core/database/schema/index';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Owner = { id: number; name: string };

type Subject = { id: number; owner_id: number };

type Comment = { id: number; subject_type: string; subject_id: number };

const articleOwners = defineTable<Owner, 'id'>({
	name: 'nested_article_owners',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

const videoOwners = defineTable<Owner, 'id'>({
	name: 'nested_video_owners',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

const articles = defineTable<Subject, 'id'>({
	name: 'nested_articles',
	primaryKey: 'id',
	columns: ['id', 'owner_id'],
});

const videos = defineTable<Subject, 'id'>({
	name: 'nested_videos',
	primaryKey: 'id',
	columns: ['id', 'owner_id'],
});

const comments = defineTable<Comment, 'id'>({
	name: 'nested_comments',
	primaryKey: 'id',
	columns: ['id', 'subject_type', 'subject_id'],
});

function declarations(enableObservers: boolean) {
	class ArticleOwner extends defineModel({
		table: 'nested_article_owners',
		fields: { id: field.number(), name: field.string(), hidden_at: field.nullable(field.string()) },
		softDeletes: { column: 'hidden_at' },
	}) {
		children() {
			return this.hasMany(Article, 'owner_id');
		}
		#kind = 'article';
		kind() {
			return this.#kind;
		}
	}

	class VideoOwner extends defineModel({
		table: 'nested_video_owners',
		fields: { id: field.number(), name: field.string(), hidden_at: field.nullable(field.string()) },
		softDeletes: { column: 'hidden_at' },
	}) {
		#kind = 'video';
		kind() {
			return this.#kind;
		}
	}

	class Article extends defineModel({
		table: 'nested_articles',
		fields: {
			id: field.number(),
			owner_id: field.number(),
			hidden_at: field.nullable(field.string()),
		},
		softDeletes: { column: 'hidden_at' },
	}) {
		owner() {
			return this.belongsTo(ArticleOwner, 'owner_id');
		}
	}

	class Video extends defineModel({
		table: 'nested_videos',
		fields: { id: field.number(), owner_id: field.number() },
	}) {
		owner() {
			return this.belongsTo(VideoOwner, 'owner_id');
		}
	}

	class VideoWithoutOwner extends defineModel({
		table: 'nested_videos',
		fields: { id: field.number(), owner_id: field.number() },
	}) {}

	class CommentModel extends defineModel({
		table: 'nested_comments',
		fields: { id: field.number(), subject_type: field.string(), subject_id: field.number() },
	}) {
		subject() {
			return this.morphTo({ article: Article, video: Video }, 'subject');
		}
	}

	class CommentWithMissingRelation extends defineModel({
		table: 'nested_comments',
		fields: { id: field.number(), subject_type: field.string(), subject_id: field.number() },
	}) {
		subject() {
			return this.morphTo({ article: Article, video: VideoWithoutOwner }, 'subject');
		}
	}

	const observers: {
		Article?: ModelObserver<Article>;
		CommentModel?: ModelObserver<CommentModel>;
	} = {};

	const articleObserver = createServiceToken<ModelObserver<Article>>('Article.observer');

	const commentObserver = createServiceToken<ModelObserver<CommentModel>>('Comment.observer');

	return {
		observers,
		modelEffects: enableObservers
			? [
					modelObserverEffects(Article, articleObserver),
					modelObserverEffects(CommentModel, commentObserver),
				]
			: [],
		services: [
			service(articleObserver, {
				lifetime: 'application',
				dependencies: [] as const,
				create: () => ({
					get retrieved() {
						return observers.Article?.retrieved;
					},
				}),
			}),
			service(commentObserver, {
				lifetime: 'application',
				dependencies: [] as const,
				create: () => ({
					get retrieved() {
						return observers.CommentModel?.retrieved;
					},
				}),
			}),
		],

		models: [
			ArticleOwner,
			VideoOwner,
			Article,
			Video,
			VideoWithoutOwner,
			CommentModel,
			CommentWithMissingRelation,
		],
		ArticleOwner,
		articleownerDefinition: ArticleOwner,
		VideoOwner,
		videoownerDefinition: VideoOwner,
		Article,
		articleDefinition: Article,
		Video,
		videoDefinition: Video,
		VideoWithoutOwner,
		videowithoutownerDefinition: VideoWithoutOwner,
		CommentModel,
		commentmodelDefinition: CommentModel,
		CommentWithMissingRelation,
		commentwithmissingrelationDefinition: CommentWithMissingRelation,
	};
}

function bindGraph(database: DatabaseSession, graph: ReturnType<typeof declarations>) {
	return {
		observers: graph.observers,
		ArticleOwner: database.model(graph.articleownerDefinition),
		ArticleOwnerClass: graph.ArticleOwner,
		VideoOwner: database.model(graph.videoownerDefinition),
		VideoOwnerClass: graph.VideoOwner,
		Article: database.model(graph.articleDefinition),
		ArticleClass: graph.Article,
		Video: database.model(graph.videoDefinition),
		VideoClass: graph.Video,
		VideoWithoutOwner: database.model(graph.videowithoutownerDefinition),
		VideoWithoutOwnerClass: graph.VideoWithoutOwner,
		CommentModel: database.model(graph.commentmodelDefinition),
		CommentModelClass: graph.CommentModel,
		CommentWithMissingRelation: database.model(graph.commentwithmissingrelationDefinition),
		CommentWithMissingRelationClass: graph.CommentWithMissingRelation,
	};
}

async function fixture<T>(
	work: (
		graph: ReturnType<typeof bindGraph> & { queries: string[]; database: DatabaseSession },
	) => T | Promise<T>,
	restrictVisibility = false,
	enableObservers = false,
) {
	const graph = declarations(enableObservers);

	const queries: string[] = [];

	return withIsolatedBoundDatabase(
		'b1_nestedmorph',
		{
			definition: {
				default: 'test',

				models: graph.models,
				modelEffects: graph.modelEffects,
			},
			services: graph.services,
			observe: (statement) => queries.push(statement.text),
		},
		async (database) => {
			await Schema.run(
				{
					unsafe: <Row>(text: string, params: readonly unknown[] = []) =>
						database.execute<Row>({ text, params }).then((rows) => [...rows]),
				},
				(schema) => {
					for (const name of [articleOwners.name, videoOwners.name]) {
						schema.create(name, (table) => {
							table.id();
							table.string('name');
							table.string('hidden_at').nullable();
						});
					}

					for (const name of [articles.name, videos.name]) {
						schema.create(name, (table) => {
							table.id();
							table.integer('owner_id');
							table.string('hidden_at').nullable();
						});
					}

					schema.create(comments.name, (table) => {
						table.id();
						table.string('subject_type');
						table.integer('subject_id');
					});
				},
			);
			const f = bindGraph(database, graph);

			for (const id of [1, 2]) {
				await database.table(f.ArticleOwner.definition.table).create({ id, name: `article-${id}` });
				await database.table(f.VideoOwner.definition.table).create({ id, name: `video-${id}` });
				await database.table(f.Article.definition.table).create({ id, owner_id: id });
				await database.table(f.Video.definition.table).create({ id, owner_id: id });
				await database.table(f.CommentModel.definition.table).create({
					id: id * 2 - 1,
					subject_type: 'article',
					subject_id: id,
				});
				await database.table(f.CommentModel.definition.table).create({
					id: id * 2,
					subject_type: 'video',
					subject_id: id,
				});
			}

			if (restrictVisibility) {
				await database.execute({
					text: `UPDATE ${articleOwners.name} SET hidden_at = 'x' WHERE id = 2`,
					params: [],
				});
				await database.execute({
					text: `UPDATE ${videoOwners.name} SET hidden_at = 'x' WHERE id = 1`,
					params: [],
				});
				await database.execute({
					text: `UPDATE ${articles.name} SET hidden_at = 'x' WHERE id = 2`,
					params: [],
				});
			}

			queries.length = 0;

			return work({ ...f, database, queries });
		},
	);
}

for (const sameName of [false, true]) {
	for (const direction of ['ASC', 'DESC'] as const) {
		test(`nested morph loading retains each target's relation owner in ${direction} order${sameName ? ' with identical class names' : ''}`, async () => {
			await fixture(async (f) => {
				if (sameName) {
					Object.defineProperty(f.ArticleClass, 'name', { value: 'Subject' });
					Object.defineProperty(f.VideoClass, 'name', { value: 'Subject' });
				}

				const rows = await f.CommentModel.query()
					.with('subject.owner')
					.orderBy({ column: 'id', direction })
					.get();

				const owners: string[] = [];

				for (const row of rows) {
					const subject = row.loaded<
						InstanceType<typeof f.ArticleClass> | InstanceType<typeof f.VideoClass>
					>('subject');

					expect(subject).toBeDefined();

					if (!subject) {
						throw new Error('Expected the morph target.');
					}

					const owner = subject.loaded<
						InstanceType<typeof f.ArticleOwnerClass> | InstanceType<typeof f.VideoOwnerClass>
					>('owner');

					expect(owner).toBeDefined();

					if (!owner) {
						throw new Error("Expected the target's own relation.");
					}

					owners.push(owner.get('name'));
					expect(owner.kind()).toBe(row.get('subject_type'));
					expect(owner).toBeInstanceOf(
						row.get('subject_type') === 'article' ? f.ArticleOwnerClass : f.VideoOwnerClass,
					);
				}

				const expected = ['article-1', 'video-1', 'article-2', 'video-2'];

				expect(owners).toEqual(direction === 'ASC' ? expected : expected.toReversed());
				// Root + two morph target tables + two nested owner tables, independent of row count.
				expect(f.queries).toHaveLength(5);
			});
		});
	}
}

for (const paths of [
	['subject', 'subject.owner'],
	['subject.owner', 'subject'],
] as const) {
	test(`flat and nested registrations keep nested model hydration: ${paths.join(', ')}`, async () => {
		await fixture(async (f) => {
			const rows = await f.CommentModel.query().with(paths).orderBy({ column: 'id' }).get();

			for (const row of rows) {
				const subject = row.loaded<
					InstanceType<typeof f.ArticleClass> | InstanceType<typeof f.VideoClass>
				>('subject');

				const owner = subject?.loaded<
					InstanceType<typeof f.ArticleOwnerClass> | InstanceType<typeof f.VideoOwnerClass>
				>('owner');

				expect(owner?.kind()).toBe(row.get('subject_type'));
			}
		});
	});
}

test('nested morph targets and their distinct owner scopes cannot expose hidden rows', async () => {
	await fixture(async (f) => {
		/* restricted */
		const rows = await f.CommentModel.query().with('subject.owner').orderBy({ column: 'id' }).get();

		const subjects = rows.map((row) =>
			row.loaded<InstanceType<typeof f.ArticleClass> | InstanceType<typeof f.VideoClass>>(
				'subject',
			),
		);

		expect(subjects[2]).toBeUndefined();
		expect(subjects[0]?.loaded<InstanceType<typeof f.ArticleOwnerClass>>('owner')?.kind()).toBe(
			'article',
		);
		expect(subjects[1]).toBeInstanceOf(f.VideoClass);
		expect(
			rows[1]?.loaded<InstanceType<typeof f.VideoClass>>('subject')?.loaded('owner'),
		).toBeUndefined();
		expect(subjects[3]?.loaded<InstanceType<typeof f.VideoOwnerClass>>('owner')?.kind()).toBe(
			'video',
		);
		expect(f.queries).toHaveLength(5);
	}, true);
});

test('a flat eager morph-to load returns the concrete model', async () => {
	await fixture(async (f) => {
		const rows = await f.CommentModel.query().with('subject').orderBy({ column: 'id' }).get();

		for (const row of rows) {
			const value = row.loaded<InstanceType<typeof f.ArticleClass>>('subject');

			expect(value).toBeInstanceOf(
				row.get('subject_type') === 'article' ? f.ArticleClass : f.VideoClass,
			);
			expect<unknown>(value?.toObject()).toEqual({
				...(row.get('subject_type') === 'article' && { hidden_at: null }),
				id: row.get('subject_id'),
				owner_id: row.get('subject_id'),
			});
		}
	});
});

test('a flat lazy morph-to load still returns the concrete model', async () => {
	await fixture(async (f) => {
		const row = await f.CommentModel.findOrFail(1);

		await row.load('subject');
		expect(row.loaded('subject')).toBeInstanceOf(f.ArticleClass);
	});
});

test('a later morph target with no nested relation reports its own missing method', async () => {
	await fixture(async (f) => {
		await expect(
			f.CommentWithMissingRelation.query().with('subject.owner').orderBy({ column: 'id' }).get(),
		).rejects.toThrow('VideoWithoutOwner has no relation method owner().');
	});
});

test('lazy nested loads keep the existing typed relation methods and private state', async () => {
	await fixture(async (f) => {
		const rows = await f.CommentModel.query().orderBy({ column: 'id' }).get();

		for (const row of rows) {
			await row.load('subject.owner');
			const subject = row.loaded<
				InstanceType<typeof f.ArticleClass> | InstanceType<typeof f.VideoClass>
			>('subject');

			const owner = subject?.loaded<
				InstanceType<typeof f.ArticleOwnerClass> | InstanceType<typeof f.VideoOwnerClass>
			>('owner');

			expect(owner?.kind()).toBe(row.get('subject_type'));
		}
	});
});

test('an already eager morph target can load a nested owner without being read again', async () => {
	await fixture(async (f) => {
		const rows = await f.CommentModel.query().with('subject').orderBy({ column: 'id' }).get();

		const row = rows[0];

		if (!row) {
			throw new Error('Expected the first comment.');
		}

		await f.database.table(f.Article.definition.table).updateById(1, { owner_id: 2 });
		f.queries.length = 0;
		await row.load('subject.owner');
		const subject = row.loaded<InstanceType<typeof f.ArticleClass>>('subject');

		expect(subject).toBeInstanceOf(f.ArticleClass);
		expect(subject?.toObject()).toEqual({ id: 1, owner_id: 1, hidden_at: null });
		const owner = subject?.loaded<InstanceType<typeof f.ArticleOwnerClass>>('owner');

		expect(owner?.kind()).toBe('article');
		expect(owner?.get('name')).toBe('article-1');
		expect(f.queries).toHaveLength(1);
	});
});

test('retrieved observers can invalidate a present eager relation before ordinary nested traversal', async () => {
	await fixture(
		async (f) => {
			f.observers.Article = {
				retrieved(model) {
					model.setLoaded('owner', undefined);
				},
			};
			const rows = await f.Article.query().with('owner.children').orderBy({ column: 'id' }).get();

			expect(
				rows.map((row) =>
					row
						.loaded<InstanceType<typeof f.ArticleOwnerClass>>('owner')
						?.loaded<Array<InstanceType<typeof f.ArticleClass>>>('children')
						?.map((child) => child.id),
				),
			).toEqual([[1], [2]]);
			expect(f.queries).toHaveLength(4);
		},
		false,
		true,
	);
});

test('retrieved observers can invalidate a present morph target before nested traversal', async () => {
	await fixture(
		async (f) => {
			f.observers.CommentModel = {
				retrieved(model) {
					model.setLoaded('subject', undefined);
				},
			};
			const rows = await f.CommentModel.query()
				.with('subject.owner')
				.orderBy({ column: 'id' })
				.get();

			const names = rows.map((row) =>
				row
					.loaded<InstanceType<typeof f.ArticleClass> | InstanceType<typeof f.VideoClass>>(
						'subject',
					)
					?.loaded<
						InstanceType<typeof f.ArticleOwnerClass> | InstanceType<typeof f.VideoOwnerClass>
					>('owner')
					?.get('name'),
			);

			expect(names).toEqual(['article-1', 'video-1', 'article-2', 'video-2']);
			expect(f.queries).toHaveLength(7);
		},
		false,
		true,
	);
});

test('retrieved observers can materialize an initially absent morph target', async () => {
	await fixture(
		async (f) => {
			await f.database.execute({ text: 'DELETE FROM nested_articles WHERE id = 2', params: [] });
			f.observers.CommentModel = {
				async retrieved(model) {
					if (Number(model.id) === 3) {
						await f.database.table(f.Article.definition.table).create({ id: 2, owner_id: 2 });
						model.setLoaded('subject', undefined);
					}
				},
			};
			const rows = await f.CommentModel.query()
				.with('subject.owner')
				.orderBy({ column: 'id' })
				.get();

			expect(
				rows.map((row) =>
					row
						.loaded<InstanceType<typeof f.ArticleClass> | InstanceType<typeof f.VideoClass>>(
							'subject',
						)
						?.loaded<
							InstanceType<typeof f.ArticleOwnerClass> | InstanceType<typeof f.VideoOwnerClass>
						>('owner')
						?.get('name'),
				),
			).toEqual(['article-1', 'video-1', 'article-2', 'video-2']);
		},
		false,
		true,
	);
});

test('retrieved observer accessors are evaluated once for each normal model hydration', async () => {
	await fixture(
		async (f) => {
			let reads = 0;

			let calls = 0;

			f.observers.CommentModel = {
				get retrieved() {
					reads++;

					return () => {
						calls++;
					};
				},
			};
			const rows = await f.CommentModel.query().orderBy({ column: 'id' }).get();

			expect(rows).toHaveLength(4);
			expect(calls).toBe(4);
			expect(reads).toBe(4);
		},
		false,
		true,
	);
});
