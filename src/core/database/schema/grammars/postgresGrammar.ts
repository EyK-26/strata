import type { Blueprint } from '../blueprint.ts';

import { compileBlueprint } from './compileStatements.ts';
import type { Grammar } from './grammar.ts';

const PostgresGrammar: Grammar = Object.freeze({
	compile(blueprint: Blueprint): string[] {
		return compileBlueprint(blueprint);
	},
});

export { PostgresGrammar };
