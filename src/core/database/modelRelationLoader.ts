import type { Model } from './model.ts';
import { getModelBinding, holdModel, isModel, type ModelPort, modelPrototype } from './modelAccess';
import { getBindingPorts } from './ormInternal';
import { Relation } from './relations/relation';
import type { AnyRelationQuery } from './relations/shared';
import { TableQuery } from './tableQuery';

/** Private nested relation loading: preserves concrete owners and absent morph targets. */
type RelationNameInput = string | readonly string[];

/** The model surface nested eager loading uses, with row and key types erased. */
interface LoadableModel {
	load: (...names: string[]) => Promise<unknown>;
	loaded: (name: string) => unknown;
	constructor: object;
	/** The model's attribute snapshot: always a plain string-keyed record. */
	toObject: () => Record<string, unknown>;
	setLoaded: (name: string, value: unknown) => unknown;
}

function flattenRelationNames(relations: ReadonlyArray<RelationNameInput>): string[] {
	const names: string[] = [];

	for (const item of relations) {
		if (typeof item === 'string') {
			if (item.length > 0) {
				names.push(item);
			}

			continue;
		}

		if (Array.isArray(item)) {
			for (const nested of item) {
				if (typeof nested === 'string' && nested.length > 0) {
					names.push(nested);
				}
			}
		}
	}

	return names;
}

function isLoadableModel(value: unknown): value is LoadableModel {
	return isModel(value);
}

function isRelation(value: unknown): value is AnyRelationQuery {
	return value instanceof Relation;
}

/** Resolve only model-defined methods, without invoking accessors or persistence methods. */
function resolveModelRelation(
	model: object,
	name: string,
	owner: string = model.constructor.name,
): AnyRelationQuery {
	const reserved = modelPrototype();

	if (name in reserved) {
		throw new TypeError(`${owner}.${name} is reserved and cannot be loaded as a relation.`);
	}

	let prototype: object | null = model;

	while (prototype && prototype !== reserved) {
		const descriptor = Object.getOwnPropertyDescriptor(prototype, name);

		if (descriptor) {
			if (typeof descriptor.value !== 'function') {
				break;
			}

			const relation: unknown = descriptor.value.call(model);

			if (!isRelation(relation)) {
				throw new TypeError(`${owner}.${name}() did not return a relation query.`);
			}

			return relation;
		}

		prototype = Object.getPrototypeOf(prototype);
	}

	throw new Error(`${owner} has no relation method ${name}().`);
}

async function eagerLoadOnModels(
	models: LoadableModel[],
	paths: string[],
	// The relations the query that read these models has just loaded, absent or not.
	justLoaded: ReadonlySet<string> = new Set(),
	preparedRoots: ReadonlyMap<object, ReadonlyMap<string, AnyRelationQuery>> = new Map(),
): Promise<void> {
	if (models.length === 0 || paths.length === 0) {
		return;
	}

	// A polymorphic edge can contain different concrete model types. Their next
	// relation methods and hydration owners cannot be borrowed from the first row.
	const byModel = new Map<object, typeof models>();

	for (const model of models) {
		const group = byModel.get(model.constructor) ?? [];

		group.push(model);
		byModel.set(model.constructor, group);
	}

	if (byModel.size > 1) {
		await Promise.all(
			[...byModel.values()].map((group) => eagerLoadOnModels(group, paths, justLoaded)),
		);

		return;
	}

	// Relations already loaded are traversed too, so every owner on the way is held.
	for (const model of models) {
		if (isModel(model)) {
			holdModel(model);
		}
	}

	const grouped = new Map<string, string[]>();

	for (const path of paths) {
		const [head, ...rest] = path.split('.');

		if (!head) {
			continue;
		}

		const nested = rest.join('.');

		const existing = grouped.get(head) ?? [];

		if (nested) {
			existing.push(nested);
		}

		grouped.set(head, existing);
	}

	await Promise.all(
		[...grouped.entries()].map(async ([head, nested]) => {
			const unloaded = justLoaded.has(head)
				? []
				: models.filter((model) => model.loaded(head) === undefined);

			const first = unloaded[0];

			if (isModel<Record<string, unknown>, 'id'>(first)) {
				const relationQuery =
					preparedRoots.get(first)?.get(head) ?? resolveModelRelation(first, head);

				const query = new TableQuery(getModelBinding<Record<string, unknown>, 'id'>(first));

				relationQuery.applyEagerLoad(query, head);
				const attached = await query.attachToRows(unloaded.map((model) => model.toObject()));

				for (const [index, model] of unloaded.entries()) {
					const row = attached[index] ?? model.toObject();

					model.setLoaded(head, relationQuery.hydrateEager(row, head));
				}
			}

			if (nested.length === 0) {
				return;
			}

			const children = models.flatMap((model) => {
				const loaded = model.loaded(head);

				return Array.isArray(loaded) ? loaded : loaded ? [loaded] : [];
			});

			await eagerLoadOnModels(children.filter(isLoadableModel), nested);
		}),
	);
}

async function loadNested(
	model: LoadableModel,
	path: string,
	preparedRoot?: AnyRelationQuery,
): Promise<void> {
	await eagerLoadOnModels(
		[model],
		[path],
		new Set(),
		preparedRoot
			? new Map([[model, new Map([[path.split('.')[0] ?? path, preparedRoot]])]])
			: new Map(),
	);
}

/** Load relations by method name (dot paths load nested) and remember them on the owner. */
function loadRelations<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
>(
	owner: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	names: RelationNameInput[],
	missingOnly = false,
): Promise<Self> {
	let plan: Array<{ name: string; query: AnyRelationQuery }>;

	try {
		getBindingPorts(port.binding).assertEditable(owner);
		plan = flattenRelationNames(names).map((name) => {
			const root = name.split('.')[0] ?? name;

			return { name, query: resolveModelRelation(owner, root).snapshot() };
		});
	} catch (error) {
		return port.binding.run(() => {
			throw error;
		});
	}

	return port.binding.run(async () => {
		for (const { name, query } of plan) {
			if (name.includes('.')) {
				// Erasure: the owner's row and key types are invariant in Model, so no generic
				// owner is assignable to the erased loading surface it implements.
				await loadNested(owner as LoadableModel, name, query);
			} else if (!missingOnly || port.relations()[name] === undefined) {
				port.relations()[name] = await query.get();
			}
		}

		return owner;
	});
}

export type { LoadableModel, RelationNameInput };
export {
	eagerLoadOnModels,
	flattenRelationNames,
	isLoadableModel,
	loadNested,
	loadRelations,
	resolveModelRelation,
};
