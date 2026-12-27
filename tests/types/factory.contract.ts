/** Public Factory composition and sync callback contracts; no runtime work. */
import {
	createFactory,
	defineFactory,
	defineFactory as defineRootFactory,
	Factory,
	Factory as RootFactory,
	type FactoryPersist,
} from '#core/database/factory';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { ModelAttributes } from '#core/database/modelQuery';

interface Row {
	id: number;
	name: string;
	parent_id?: number;
}

interface State {
	serial: number;
}

interface Dependencies {
	prefix: string;
	persist: FactoryPersist<Row>;
}

export const stateful = defineFactory<Row, Dependencies, State>({
	initialState: () => ({ serial: 0 }),
	forkState: (state) => ({ serial: state.serial }),
	construct: (state, dependencies) => ({
		definition: () => ({ id: 0, name: `${dependencies.prefix}${state.serial++}` }),
		persist: (values) => dependencies.persist(values),
	}),
});

export const inferred = defineFactory({
	initialState: (): State => ({ serial: 0 }),
	forkState: (state: Readonly<State>) => ({ serial: state.serial }),
	construct: (state: State, dependencies: Dependencies) => ({
		definition: (): Row => ({ id: 0, name: `${dependencies.prefix}${state.serial++}` }),
		persist: (values: Partial<Row>) => dependencies.persist(values),
	}),
});

export const pure = defineRootFactory<Row>({
	construct: () => ({ definition: () => ({ id: 0, name: 'pure' }) }),
});

export function checkFactoryTypes(dependencies: Dependencies) {
	const factory = RootFactory.from(stateful, dependencies);

	const one: Row = factory.make();

	const many: Row[] = factory.count(1).state({ name: 'counted' }).make();

	const created: Promise<Row> = factory.create();

	const createdMany: Promise<Row[]> = factory.count(2).create();

	const crossRoot: Row = Factory.from(pure).make();

	const crossInferred: Row = Factory.from(inferred, dependencies).make();

	factory.afterMaking((row) => {
		row.name = 'sync';
	});
	factory.afterCreating(async (row) => {
		await dependencies.persist(row);
	});
	factory.for({ id: 1 }, 'parent_id');
	factory.has(factory.count(1), 'parent_id');
	// @ts-expect-error selected dependencies are required
	Factory.from(stateful);
	// @ts-expect-error dependency type must match
	Factory.from(stateful, { prefix: 3, persist: dependencies.persist });
	// @ts-expect-error persistence must return a complete Row
	Factory.from(stateful, { prefix: 'x', persist: async () => ({ id: 1 }) });
	// @ts-expect-error counted result is always an array, including count(1)
	const wrongCount: Row = factory.count(1).make();

	// @ts-expect-error uncounted result is a single record
	const wrongSingle: Row[] = factory.make();

	// @ts-expect-error async afterMaking is unsupported
	factory.afterMaking(async (row) => {
		row.name = 'async';
	});
	// @ts-expect-error numeric expression return is not synchronous undefined
	factory.afterMaking((row) => row.name.length);
	const voidCallback: (row: Row) => void = (row) => {
		row.name = 'void';
	};

	// @ts-expect-error known void helpers must be wrapped explicitly
	factory.afterMaking(voidCallback);
	factory.afterMaking((row) => {
		voidCallback(row);
	});
	// @ts-expect-error unknown foreign key rejected without string widening
	factory.for({ id: 1 }, 'missing');
	// @ts-expect-error relation-name shorthand remains outside the bounded key contract
	factory.for({ id: 1 }, 'parent');
	// @ts-expect-error unknown record fields rejected
	factory.state({ missing: true });
	// @ts-expect-error Factory must be constructed through an explicit definition
	new Factory();
	void [one, many, created, createdMany, crossRoot, crossInferred, wrongCount, wrongSingle];
}

// A generated model factory has different fixture and persistence results.
class Article extends defineModel({
	table: 'articles',
	primaryKey: 'slug',
	fields: { slug: field.string(), title: field.string(), related_slug: field.string().nullable() },
}) {}

type Attributes = ModelAttributes<Article>;

function articleFactory(definition: () => Attributes) {
	return createFactory<Attributes, Article>({
		definition,
		persist: (values) => Article.create({}, values),
	});
}

export function checkGeneratedTypes() {
	const factory = articleFactory(() => ({ slug: 'fixture', title: 'Fixture', related_slug: null }));

	const attributes: Attributes = factory.make();

	const many: Attributes[] = factory.makeMany([{ title: 'draft' }]);

	const batch: Promise<Article[]> = factory.createMany([{ title: 'published' }]);

	// @ts-expect-error Batch overrides use the same validated attribute keys as make.
	factory.makeMany([{ missing: true }]);

	const created: Promise<Article> = factory.create();

	const counted: Promise<Article[]> = factory.count(2).state({ title: 'Example' }).create();

	const inferred = createFactory({
		definition: () => attributes,
		persist: (values) => Article.create({}, values),
	});

	const inferredModel: Promise<Article> = inferred.create();

	createFactory<Attributes, Article>({
		definition: () => attributes,
		// @ts-expect-error A plain row cannot stand in for the hydrated model result.
		persist: async () => attributes,
	});
	factory.has(factory, 'related_slug');
	factory.afterCreating((created) => {
		const slug: string = created.id;

		void slug;
	});
	// @ts-expect-error Generated fixtures require a complete attribute definition.
	articleFactory(() => ({ slug: 'incomplete' }));
	// @ts-expect-error In-memory fixture attributes have no hydrated model methods.
	attributes.get('title');
	// @ts-expect-error Factory relationships use a declared child column name.
	factory.has(factory, 'related');
	void [many, batch, created, counted, inferredModel];
}
