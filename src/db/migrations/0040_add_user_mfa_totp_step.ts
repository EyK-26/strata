import { Schema } from '../../framework/public-api.ts';

import type { Migration } from './types';

const migration: Migration = {
	name: '0040_add_user_mfa_totp_step',
	async up(db) {
		await Schema.run(db, 'pgsql', (schema) => {
			schema.table('users', (table) => {
				table.bigInteger('mfa_last_totp_step').nullable();
			});
		});
	},
	async down(db) {
		await Schema.run(db, 'pgsql', (schema) => {
			schema.table('users', (table) => {
				table.dropColumn('mfa_last_totp_step');
			});
		});
	},
};

export default migration;
