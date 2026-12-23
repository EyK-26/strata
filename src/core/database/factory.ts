import { foreignKeyFromTable } from './inflection.ts';
import { Model } from './model.ts';
import { getModelBinding } from './modelAccess.ts';

const construction: unique symbol = Symbol('factory.construction');

declare const definitionType: unique symbol;
type FactoryPersist<R extends object, Created extends object = R> = (
	values: Partial<R>,
) => Promise<Created>;

interface FactoryBehavior<R extends object, Created extends object = R> {
	definition(): R;
	persist?: FactoryPersist<R, Created>;
}

interface FactoryConstruction<R extends object, D, S, Created extends object = R> {
	initialState(): S;
	forkState(state: Readonly<S>): S;
	construct(state: S, dependencies: D): FactoryBehavior<R, Created>;
}

interface StatelessFactoryConstruction<R extends object, D, Created extends object = R> {
	construct(dependencies: D): FactoryBehavior<R, Created>;
}

interface ConstructedFactory<R extends object, Created extends object> {
	readonly behavior: FactoryBehavior<R, Created>;
	fork(): ConstructedFactory<R, Created>;
}

interface FactoryDefinition<R extends object, D, Created extends object = R> {
	/** Type-only brand fixing R and D; never present at runtime. */
	readonly [definitionType]?: {
		readonly record: (record: R) => R;
		readonly dependencies: (deps: D) => D;
	};
	readonly [construction]: (dependencies: D) => ConstructedFactory<R, Created>;
}

function defineFactory<R extends object, D, S, Created extends object = R>(
	spec: FactoryConstruction<R, D, S, Created>,
): FactoryDefinition<R, D, Created>;
function defineFactory<R extends object, D = undefined, Created extends object = R>(
	spec: StatelessFactoryConstruction<R, D, Created>,
): FactoryDefinition<R, D, Created>;
function defineFactory<R extends object, D, S, Created extends object>(
	spec: FactoryConstruction<R, D, S, Created> | StatelessFactoryConstruction<R, D, Created>,
): FactoryDefinition<R, D, Created> {
	let create: (dependencies: D) => ConstructedFactory<R, Created>;

	if ('initialState' in spec) {
		const initialState = spec.initialState.bind(spec);

		const forkState = spec.forkState.bind(spec);

		const construct = spec.construct.bind(spec);

		create = (dependencies) => {
			const build = (state: S): ConstructedFactory<R, Created> => ({
				behavior: construct(state, dependencies),
				fork: () => build(forkState(state)),
			});

			return build(initialState());
		};
	} else {
		const construct = spec.construct.bind(spec);

		create = (dependencies) => {
			const build = (): ConstructedFactory<R, Created> => ({
				behavior: construct(dependencies),
				fork: build,
			});

			return build();
		};
	}

	const definition: FactoryDefinition<R, D, Created> = Object.freeze({ [construction]: create });

	return definition;
}

type FactoryParent = { id?: unknown };

type FactoryState<TRecord extends object> =
	Partial<TRecord> | ((record: TRecord) => Partial<TRecord>);

type FactorySequence<TRecord extends object> =
	Partial<TRecord> | ((index: number) => Partial<TRecord>);

/** The foreign key is a column name derived by convention, not necessarily a declared key. */
type ParentAssociation = {
	foreignKey: string;
	value: unknown;
};

/** A child factory with its record type closed over, so children of any record type can share a list. */
interface RelatedFactory {
	fork(): RelatedFactory;
	forParent(parent: FactoryParent): { create(): Promise<unknown> };
}

type FactoryMakeResult<TRecord extends object, Counted extends boolean> = Counted extends true
	? TRecord[]
	: TRecord;

function inferFactoryForeignKey(parent: FactoryParent): string {
	if (parent instanceof Model) {
		return foreignKeyFromTable(getModelBinding(parent).table.name);
	}

	throw new Error('Factory.for() requires a foreign key or a parent Model.');
}

class Factory<
	TRecord extends object,
	Counted extends boolean = false,
	Created extends object = TRecord,
> {
	private quantity = 1;
	private counted = false;
	private sequenceIndex = 0;
	private stateTransforms: Array<FactoryState<TRecord>> = [];
	private sequenceItems: Array<FactorySequence<TRecord>> = [];
	private parentAssociations: ParentAssociation[] = [];
	private children: RelatedFactory[] = [];
	private afterMakingCallbacks: Array<(record: TRecord) => undefined> = [];
	private afterCreatingCallbacks: Array<(result: Created) => void | Promise<void>> = [];
	private constructor(private readonly instance: ConstructedFactory<TRecord, Created>) {}

	static from<R extends object, Output extends object = R>(
		definition: FactoryDefinition<R, undefined, Output>,
	): Factory<R, false, Output>;
	static from<R extends object, D, Output extends object = R>(
		definition: FactoryDefinition<R, D, Output>,
		dependencies: D,
	): Factory<R, false, Output>;
	// The one-argument overload only admits definitions whose dependencies are `undefined`.
	static from<R extends object, D, Output extends object>(
		definition: FactoryDefinition<R, D | undefined, Output>,
		dependencies?: D,
	): Factory<R, false, Output> {
		return new Factory(definition[construction](dependencies));
	}

	/** `Counted` is type-only; callers changing it also set the runtime `counted` flag. */
	private fork<NextCounted extends boolean = Counted>(): Factory<TRecord, NextCounted, Created> {
		const next = new Factory<TRecord, NextCounted, Created>(this.instance.fork());

		next.quantity = this.quantity;
		next.counted = this.counted;
		next.sequenceIndex = this.sequenceIndex;
		next.stateTransforms = [...this.stateTransforms];
		next.sequenceItems = [...this.sequenceItems];
		next.parentAssociations = [...this.parentAssociations];
		next.children = this.children.map((child) => child.fork());
		next.afterMakingCallbacks = [...this.afterMakingCallbacks];
		next.afterCreatingCallbacks = [...this.afterCreatingCallbacks];

		return next;
	}

	private static related<
		TRelated extends object,
		RelatedCounted extends boolean,
		RelatedCreated extends object,
	>(
		factory: Factory<TRelated, RelatedCounted, RelatedCreated>,
		foreignKey: (keyof TRelated & string) | undefined,
	): RelatedFactory {
		return {
			fork: () => Factory.related(factory.fork(), foreignKey),
			forParent: (parent) => factory.for(parent, foreignKey),
		};
	}

	count(quantity: number): Factory<TRecord, true, Created> {
		if (!Number.isInteger(quantity) || quantity < 1) {
			throw new Error('Factory.count() requires a positive integer.');
		}

		const next = this.fork<true>();

		next.quantity = quantity;
		next.counted = true;

		return next;
	}

	state(state: FactoryState<TRecord>): Factory<TRecord, Counted, Created> {
		const next = this.fork();

		next.stateTransforms = [
			...this.stateTransforms,
			typeof state === 'function' ? state : { ...state },
		];

		return next;
	}

	sequence(...items: Array<FactorySequence<TRecord>>): Factory<TRecord, Counted, Created> {
		if (items.length === 0) {
			throw new Error('Factory.sequence() requires at least one attribute set.');
		}

		const next = this.fork();

		next.sequenceItems = [
			...this.sequenceItems,
			...items.map((item) => (typeof item === 'function' ? item : { ...item })),
		];

		return next;
	}

	for(
		parent: FactoryParent,
		foreignKey?: keyof TRecord & string,
	): Factory<TRecord, Counted, Created> {
		const id = parent.id;

		if (id === undefined || id === null) {
			throw new Error('Factory.for() requires a parent with an id.');
		}

		const key = foreignKey ?? inferFactoryForeignKey(parent);

		const next = this.fork();

		next.parentAssociations = [...this.parentAssociations, { foreignKey: key, value: id }];

		return next;
	}

	recycle(
		parent: FactoryParent,
		foreignKey?: keyof TRecord & string,
	): Factory<TRecord, Counted, Created> {
		return this.for(parent, foreignKey);
	}

	afterMaking(callback: (record: TRecord) => undefined): Factory<TRecord, Counted, Created> {
		const next = this.fork();

		next.afterMakingCallbacks = [...this.afterMakingCallbacks, callback];

		return next;
	}

	afterCreating(
		callback: (result: Created) => void | Promise<void>,
	): Factory<TRecord, Counted, Created> {
		const next = this.fork();

		next.afterCreatingCallbacks = [...this.afterCreatingCallbacks, callback];

		return next;
	}

	has<TRelated extends object, RelatedCounted extends boolean, RelatedCreated extends object>(
		factory: Factory<TRelated, RelatedCounted, RelatedCreated>,
		foreignKey?: keyof TRelated & string,
	): Factory<TRecord, Counted, Created> {
		const next = this.fork();

		next.children = [...this.children, Factory.related(factory.fork(), foreignKey)];

		return next;
	}

	// `counted` is set exactly when `Counted` is true, so each branch matches FactoryMakeResult.
	make(overrides?: Partial<TRecord>): FactoryMakeResult<TRecord, Counted>;
	make(overrides: Partial<TRecord> = {}): TRecord | TRecord[] {
		if (!this.counted) {
			return this.makeOne(overrides);
		}

		return Array.from({ length: this.quantity }, () => this.makeOne(overrides));
	}

	create(overrides?: Partial<TRecord>): Promise<FactoryMakeResult<Created, Counted>>;
	async create(overrides: Partial<TRecord> = {}): Promise<Created | Created[]> {
		if (!this.counted) {
			return await this.createOne(overrides);
		}

		const records: Created[] = [];

		for (let index = 0; index < this.quantity; index += 1) {
			records.push(await this.createOne(overrides));
		}

		return records;
	}

	/** One record per override, irrespective of count(). */
	makeMany(records: readonly Partial<TRecord>[]): TRecord[] {
		return records.map((row) => this.makeOne(row));
	}

	/** Keep callback, sequence and relation ordering identical to individual create calls. */
	async createMany(records: readonly Partial<TRecord>[]): Promise<Created[]> {
		const created: Created[] = [];

		const captured = records.map((record) => ({ ...record }));

		for (const row of captured) {
			created.push(await this.createOne(row));
		}

		return created;
	}

	private makeOne(overrides: Partial<TRecord> = {}): TRecord {
		let record = { ...this.instance.behavior.definition() };

		for (const state of this.stateTransforms) {
			const patch = typeof state === 'function' ? state(record) : state;

			record = { ...record, ...patch };
		}

		if (this.sequenceItems.length > 0) {
			const item = this.sequenceItems[this.sequenceIndex % this.sequenceItems.length];

			const patch = typeof item === 'function' ? item(this.sequenceIndex) : item;

			record = { ...record, ...patch };
			this.sequenceIndex += 1;
		}

		const associated: Record<string, unknown> = Object.create(null);

		for (const association of this.parentAssociations) {
			associated[association.foreignKey] = association.value;
		}

		record = { ...record, ...associated };

		const made = {
			...record,
			...overrides,
		};

		for (const callback of this.afterMakingCallbacks) {
			callback(made);
		}

		return made;
	}

	private async createOne(overrides: Partial<TRecord> = {}): Promise<Created> {
		return this.persistCreated(this.makeOne(overrides));
	}

	private async persistCreated(record: TRecord): Promise<Created> {
		const created = await this.persist(this.insertable(record));

		// Validate every association before starting a child write. Every started
		// sibling is then joined, including synchronous invocation failures.
		const children = this.children.map((child) => child.forParent(created));

		const outcomes = await Promise.allSettled(
			children.map((child) => Promise.resolve().then(() => child.create())),
		);

		const errors = outcomes.flatMap((outcome) =>
			outcome.status === 'rejected' ? [outcome.reason] : [],
		);

		if (errors.length === 1) {
			throw errors[0];
		}

		if (errors.length) {
			throw new AggregateError(errors, 'Factory children failed.');
		}

		for (const callback of this.afterCreatingCallbacks) {
			await callback(created);
		}

		return created;
	}

	private insertable(record: TRecord): Partial<TRecord> {
		const values: Partial<TRecord> & { id?: unknown } = { ...record };

		if (values.id === undefined || values.id === null) {
			delete values.id;
		}

		return values;
	}

	private async persist(values: Partial<TRecord>): Promise<Created> {
		if (!this.instance.behavior.persist) {
			throw new Error('Factory.persist() must be supplied to use create().');
		}

		return this.instance.behavior.persist(values);
	}
}

export type {
	FactoryBehavior,
	FactoryConstruction,
	FactoryDefinition,
	FactoryMakeResult,
	FactoryParent,
	FactoryPersist,
	StatelessFactoryConstruction,
};
export { defineFactory, Factory };

/** Create a factory with explicit persistence supplied by the active invocation. */
function createFactory<R extends object, Created extends object = R>(
	behavior: FactoryBehavior<R, Created>,
): Factory<R, false, Created> {
	return Factory.from(defineFactory({ construct: () => behavior }));
}

export { createFactory };
