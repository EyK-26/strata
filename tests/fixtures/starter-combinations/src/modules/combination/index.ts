/** The models and observers of the ORM combination, registered as a module of the application. */
import type { AppModule } from '#bootstrap/contracts';
import { defineObserver } from '#bootstrap/listeners';
import { defineModel, field } from '#core/database/modelAuthoring';

class Line extends defineModel({
	table: 'combination_lines',
	fields: {
		id: field.number(),
		order_id: field.number(),
		kind: field.string(),
		score: field.number(),
		deleted_at: field.nullable(field.string()),
	},
	softDeletes: true,
}) {
	static $guarded = [];
	static $timestamps = false;
}

class Order extends defineModel({
	table: 'combination_orders',
	fields: { id: field.number(), reference: field.string(), status: field.string() },
}) {
	static $guarded = [];
	static $timestamps = false;

	lines() {
		return this.hasMany(Line, 'order_id');
	}
	recentLines() {
		return this.lines().where({ kind: 'keep' }).orderBy({ score: 'DESC', id: 'ASC' }).limit(1);
	}
}

class ObservedOrder extends defineModel({
	table: 'combination_orders',
	fields: { id: field.number(), reference: field.string(), status: field.string() },
}) {
	static $guarded = [];
	static $timestamps = false;
}

class FrozenOrder extends defineModel({
	table: 'combination_orders',
	fields: { id: field.number(), reference: field.string(), status: field.string() },
}) {
	static $guarded = [];
	static $timestamps = false;
}

export default {
	name: 'combination',
	models: [Line, Order, ObservedOrder, FrozenOrder],
	listeners: [
		defineObserver(ObservedOrder, {
			async saving(model) {
				await Promise.resolve();
				model.mergeAttributes({ status: 'saved' });
			},
			async creating(model) {
				await Promise.resolve();
				model.mergeAttributes({ status: 'created' });
			},
		}),
		defineObserver(FrozenOrder, {
			creating(model) {
				model.mergeAttributes({ status: 'frozen-observer' });
			},
		}),
	],
} satisfies AppModule;

export { FrozenOrder, Line, ObservedOrder, Order };
