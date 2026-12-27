import { defineMigration } from '#core/database/migrations/runner';

export default defineMigration({
	name: '0001_things',
	up(schema) {
		schema.create('things', (table) => {
			table.id();
			table.string('name', 255);
		});
	},
	down() {},
});
