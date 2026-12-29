import { isDeepStrictEqual } from 'node:util';

import type { BoundModel, ModelBinding, ModelDefinition, ModelState } from './definitions';
import type { Model } from './model.ts';
import { followModel, getModelBinding, inspectModelState } from './modelAccess.ts';
import {
	applyCasts,
	assignableValues,
	assignedValues,
	type LoadedAttributes,
	type ModelCasts,
	snapshotAttributes,
} from './modelAttributes.ts';
import type { AnyModel } from './modelQuery.ts';
import { getBindingPorts, type Session, takeInput } from './ormInternal';
import { assertWriteData } from './queryExpression.ts';
import { TableQuery } from './tableQuery.ts';

/*
 * One model definition on one binding: its attribute metadata, casts and hydration. The query
 * statics are BoundModelFacade's, which extends this; persistence and queries need only this.
 */

class ModelMapper<R extends object, K extends keyof R & string, M extends Model<R, K>> {
	declare readonly prototype: M;
	readonly #binding: ModelBinding<R, K>;
	constructor(binding: ModelBinding<R, K>) {
		this.#binding = binding;
	}
	get binding(): ModelBinding<R, K> {
		return this.#binding;
	}
	get definition(): ModelDefinition<R, K, M> {
		const definition = getBindingPorts(this.binding).modelDefinition;

		if (!definition) {
			throw new TypeError('A model requires a registered definition.');
		}

		// Existential recovery: the ports carry the binding's own model definition with its
		// type parameters erased; the facade was created for exactly that definition.
		return definition as ModelDefinition<R, K, M>;
	}
	/**
	 * The binding's prepared model constructor. Ports are typed per row (`R`/`K`) only, so they
	 * return `Model<R, K>`; the registry prepares this facade's binding from exactly the
	 * definition that constructs `M` (the same invariant as {@link definition}), so every
	 * construction through this facade recovers `M` here and nowhere else.
	 */
	#preparedConstructor(): (state: ModelState<R>) => M {
		const { instantiate } = getBindingPorts(this.binding);

		if (!instantiate) {
			throw new TypeError('A model requires a prepared constructor.');
		}

		return (state) => instantiate(state) as M;
	}
	get name(): string {
		return this.definition.name;
	}
	get $fillable(): readonly string[] | undefined {
		return this.definition.attributes.fillable;
	}
	get $guarded(): readonly string[] | true | undefined {
		return this.definition.attributes.guarded;
	}
	get $casts(): ModelCasts {
		return this.definition.attributes.casts ?? {};
	}
	get $timestamps(): boolean {
		return this.definition.attributes.timestamps ?? true;
	}
	get $hidden(): readonly string[] | undefined {
		return this.definition.attributes.hidden;
	}
	get $visible(): readonly string[] | undefined {
		return this.definition.attributes.visible;
	}
	get $appends(): readonly string[] | undefined {
		return this.definition.attributes.appends;
	}
	on(session: Session): ModelMapper<R, K, M> {
		return new ModelMapper(getBindingPorts(this.binding).onSession(session));
	}
	tableQuery(): TableQuery<R, K> {
		return new TableQuery(this.binding);
	}
	hydrateAttributes<A extends object>(values: A): A {
		// A partial attribute record widens to the erased record applyCasts transforms; the
		// result carries A's declared (hydrated) value types, which only the casts establish.
		const raw: Partial<A> = values;

		return applyCasts(raw, this.$casts, 'hydrate') as A;
	}
	dehydrateAttributes(values: LoadedAttributes): Promise<LoadedAttributes> {
		return takeInput(
			() => {
				getBindingPorts(this.binding).assertActive();
				assertWriteData(values);

				return snapshotAttributes(values);
			},
			(captured) => this.binding.run(() => applyCasts(captured, this.$casts, 'dehydrate')),
		);
	}
	hydrate(values: Partial<R>, exists = true): M {
		getBindingPorts(this.binding).assertActive();
		const instantiate = this.#preparedConstructor();

		const attributes = this.hydrateAttributes(snapshotAttributes(values));

		const state: ModelState<R> = {
			attributes,
			// What the row held when it was loaded, which a record without a row has not been.
			original: exists ? snapshotAttributes(attributes) : {},
			exists,
			hidden: [],
			visible: undefined,
			appends: [],
		};

		return instantiate(state);
	}
	newRecord(values: Partial<R>): M {
		getBindingPorts(this.binding).assertActive();
		assertWriteData(values);
		const attributes = assignableValues(this, values);

		return this.hydrate(assignedValues(attributes, this.$casts), false);
	}
	bind(source: NoInfer<M>): M {
		const sourceBinding = followModel(source);

		const from = getBindingPorts(sourceBinding);

		const target = getBindingPorts(this.binding);

		if (
			from.app !== target.app ||
			from.pool !== target.pool ||
			sourceBinding.definition !== this.binding.definition ||
			!isDeepStrictEqual(from.workspace, target.workspace)
		) {
			throw new TypeError('Model binding authority mismatch.');
		}

		from.assertBindable(source);
		target.assertActive();

		const state = inspectModelState(source);

		return this.#preparedConstructor()(state);
	}
}

/** The mapper behind a bound model; the query statics run with `this` bound to one. */
function mapperOf<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	model: BoundModel<R, K, M>,
): ModelMapper<R, K, M>;
function mapperOf(model: object): ModelMapper<Record<string, unknown>, 'id', AnyModel>;
function mapperOf(model: object): object {
	if (!(model instanceof ModelMapper)) {
		throw new TypeError('Expected a bound model facade.');
	}

	return model;
}

/** The mapper of the model a record belongs to. */
function recordMapper<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): ModelMapper<R, K, Model<R, K>> {
	return new ModelMapper(getModelBinding(entity));
}

export { ModelMapper, mapperOf, recordMapper };
