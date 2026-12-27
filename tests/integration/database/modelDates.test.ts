import { expect, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { type ModelObserver, modelObserverEffects } from '#core/database/definitions';
import { defineModel, field } from '#core/database/modelAuthoring';
import { op } from '#core/database/queryExpression';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

class Visit extends defineModel({
	table: 'dated_visits',
	fields: {
		id: field.number(),
		day: field.date(),
		at: field.nullable(field.timestamp()),
		updated_at: field.nullable(field.timestamp()),
	},
}) {
	static $fillable = ['day', 'at'] as const;
}

const Watcher = createServiceToken<ModelObserver<Visit>>('dates.observer');

test('a date assigned as text is a Date for observers, and the stored day is not a change', async () => {
	const seen: unknown[] = [];

	await withIsolatedBoundDatabase(
		'model_dates_observed',
		{
			definition: {
				models: [Visit],
				modelEffects: [modelObserverEffects(Visit, Watcher)],
			},
			services: [
				valueService(Watcher, {
					saving: (visit) => {
						seen.push(visit.get('day'));
					},
				}),
			],
		},
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE dated_visits(id SERIAL PRIMARY KEY, day DATE NOT NULL, at TIMESTAMPTZ, updated_at TIMESTAMPTZ)',
				params: [],
			});
			const Visits = database.model(Visit);

			const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

			const visit = await Visits.create({ day: '2026-03-01' });

			await visit.update({ day: '2026-03-02' });
			await visit.fill({ day: '2026-03-03' }).save();
			await Visits.updateOrCreate({ id: visit.id }, { day: '2026-03-04' });
			expect(seen).toEqual(['01', '02', '03', '04'].map((date) => day(`2026-03-${date}`)));

			const stored = await Visits.findOrFail(visit.id);

			const written = stored.get('updated_at');

			await stored.update({ day: '2026-03-04' });
			expect(stored.wasChanged('day')).toBe(false);
			expect((await Visits.findOrFail(visit.id)).get('updated_at')).toEqual(written);

			await expect(stored.update({ day: '2026-02-31' })).rejects.toThrow('"day" must be');
			expect(stored.get('day')).toEqual(day('2026-03-04'));
		},
	);
});

test('date and timestamp fields are a Date whether or not the model is saved', async () => {
	await withIsolatedBoundDatabase(
		'model_dates',
		{ definition: { models: [Visit] } },
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE dated_visits(id SERIAL PRIMARY KEY, day DATE NOT NULL, at TIMESTAMPTZ, updated_at TIMESTAMPTZ)',
				params: [],
			});
			const Visits = database.model(Visit);

			const day = new Date('2026-03-05T00:00:00.000Z');

			const at = new Date('2026-03-05T08:30:00.000Z');

			const unsaved = Visits.newFromRecord({}, false).fill({
				day: '2026-03-05',
				at: '2026-03-05T10:30:00+02:00',
			});

			expect(unsaved.get('day')).toEqual(day);
			expect(unsaved.get('at')).toEqual(at);
			expect(unsaved.fill({ at: null }).get('at')).toBeNull();

			const created = await Visits.create({ day: '2026-03-05', at });

			expect(created.get('day')).toEqual(day);
			await created.update({ day: '2026-03-06' });
			expect(created.get('day')).toEqual(new Date('2026-03-06T00:00:00.000Z'));

			const read = await Visits.where({ day: '2026-03-06' })
				.whereIn('at', [at.toISOString()])
				.get();

			expect(read.map((row) => [row.get('day'), row.get('at')])).toEqual([
				[new Date('2026-03-06T00:00:00.000Z'), at],
			]);
			// A filter is read by PostgreSQL, in any form it knows.
			expect(
				await Visits.query()
					.where({ at: op({ gt: '2026-03-05' }) })
					.count(),
			).toBe(1);

			const dayForm = '"day" must be a Date or a valid ISO date (YYYY-MM-DD).';

			const atForm = '"at" must be a Date or an ISO 8601 date and time with a time zone.';

			// Assignment takes what the validation rules take: these depend on the process time zone.
			for (const value of ['2026-03-05T00:00', '2026/03/05', '2026-02-30', 'soon', '']) {
				await expect(Visits.create({ day: value })).rejects.toThrow(dayForm);
			}

			const local = '2026-03-05T10:00:00';

			await expect(Visits.create({ day, at: local })).rejects.toThrow(atForm);
			await expect(created.update({ at: local })).rejects.toThrow(atForm);
			await expect(Visits.query().update({ at: local })).rejects.toThrow(atForm);
			await expect(Visits.insertMany([{ day, at: local }])).rejects.toThrow(atForm);
			await expect(Visits.firstOrCreate({ at: local })).rejects.toThrow(atForm);
			expect(() => unsaved.fill({ at: local })).toThrow(atForm);
			expect(() => Visits.newFromRecord({ at: local }, false)).toThrow(atForm);
			expect(Visits.newFromRecord({ day: '2026-03-05' }, false).get('day')).toEqual(day);
		},
	);
});
