import type { DatabaseDriver } from '../driver.ts';

import type { Grammar } from './grammar.ts';
import { PostgresGrammar } from './postgresGrammar.ts';

function grammarForDriver(driver: DatabaseDriver): Grammar {
	switch (driver) {
		case 'pgsql':
			return PostgresGrammar;
		default:
			throw new Error(`Unsupported database driver: ${driver satisfies never}`);
	}
}

export { grammarForDriver, PostgresGrammar };
