/** The models and observers of the ORM combination, registered as a module of the application. */
import type { AppModule } from '#bootstrap/contracts';
import { service } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import type { ModelObserver } from '#core/database/definitions';
import { defineModel, Model } from '#core/database/model';
import { defineTable } from '#core/database/table';

type OrderRow = { id: number; reference: string; status: string };
type LineRow = {
	id: number;
	order_id: number;
	kind: string;
	score: number;
	deleted_at: string | null;
};
type Pivot = { id: number; owner_id: number; child_id: number };
const orderTable = defineTable<OrderRow, 'id'>({
	name: 'combination_orders',
	primaryKey: 'id',
	columns: ['id', 'reference', 'status'],
});
const lineTable = defineTable<LineRow, 'id'>({
	name: 'combination_lines',
	primaryKey: 'id',
	columns: ['id', 'order_id', 'kind', 'score', 'deleted_at'],
	softDeletes: true,
});
const pivotTable = defineTable<Pivot, 'id'>({
	name: 'combination_pivot',
	primaryKey: 'id',
	columns: ['id', 'owner_id', 'child_id'],
});
class LineEntity extends Model<LineRow, 'id'> {}
class OrderEntity extends Model<OrderRow, 'id'> {
	lines() {
		return this.hasMany(lineDefinition, 'order_id');
	}
	recentLines() {
		return this.lines().where({ kind: 'keep' }).orderBy({ score: 'DESC', id: 'ASC' }).limit(1);
	}
}
const lineDefinition = defineModel({
	name: 'Line',
	table: lineTable,
	dependencies: [] as const,
	attributes: { guarded: [], timestamps: false },
	construct: (state, binding) => new LineEntity(state, binding),
});
const orderDefinition = defineModel({
	name: 'Order',
	table: orderTable,
	dependencies: [] as const,
	attributes: { guarded: [], timestamps: false },
	construct: (state, binding) => new OrderEntity(state, binding),
});
let casts = 0;
class ObservedOrderEntity extends OrderEntity {}
class FrozenOrderEntity extends OrderEntity {}
const observedObserver =
	createServiceToken<ModelObserver<ObservedOrderEntity>>('combination.observed');
const frozenObserver = createServiceToken<ModelObserver<FrozenOrderEntity>>('combination.frozen');
const observedDefinition = defineModel({
	name: 'ObservedOrder',
	table: orderTable,
	dependencies: [] as const,
	attributes: {
		guarded: [],
		timestamps: false,
		async dehydrate(attributes) {
			casts++;
			return 'reference' in attributes
				? { ...attributes, reference: `stored:${attributes.reference}` }
				: { ...attributes };
		},
	},
	observers: [observedObserver],
	construct: (state, binding) => new ObservedOrderEntity(state, binding),
});
const frozenDefinition = defineModel({
	name: 'FrozenOrder',
	table: orderTable,
	dependencies: [] as const,
	attributes: {
		guarded: [],
		timestamps: false,
		dehydrate: (attributes) => Object.freeze({ ...attributes }),
	},
	observers: [frozenObserver],
	construct: (state, binding) => new FrozenOrderEntity(state, binding),
});
export default {
	name: 'combination',
	models: [lineDefinition, orderDefinition, observedDefinition, frozenDefinition],
	providers: [
		service(observedObserver, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => ({
				async saving(model) {
					await Promise.resolve();
					model.mergeAttributes({ status: 'saved' });
				},
				async creating(model) {
					await Promise.resolve();
					model.mergeAttributes({ status: 'created' });
				},
			}),
		}),
		service(frozenObserver, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => ({
				creating(model) {
					model.mergeAttributes({ status: 'frozen-observer' });
				},
			}),
		}),
	],
} satisfies AppModule;

export {
	casts,
	frozenDefinition,
	lineDefinition,
	lineTable,
	observedDefinition,
	orderDefinition,
	orderTable,
	pivotTable,
};
export type { LineEntity as Line, LineRow, Pivot };
