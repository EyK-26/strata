import { fileURLToPath } from 'node:url';

import stylistic from '@stylistic/eslint-plugin';
import * as oxcParser from 'eslint-parser-oxc';
import { globalIgnores, includeIgnoreFile } from 'eslint/config';

const gitignorePath = fileURLToPath(new URL('./.gitignore', import.meta.url));

const declarations = [
	'const',
	'let',
	'var',
	'using',
	'function',
	'class',
	'type',
	'interface',
	'enum',
	{ selector: 'ExportNamedDeclaration[declaration]' },
	{ selector: 'ExportDefaultDeclaration[declaration.type=/Declaration$/]' },
];

/** The framework takes the environment from its caller; only these files read the live one. */
const environmentReaders = [
	'packages/strata-framework/cli/applicationCommands.ts',
	'packages/strata-framework/cli/commandDefinitions.ts',
	'packages/strata-framework/cli/commands/accounts.ts',
	'packages/strata-framework/cli/commands/dev.ts',
	'packages/strata-framework/cli/commands/migrate.ts',
	'packages/strata-framework/cli/devServer.ts',
	'packages/strata-framework/cli/loadApplication.ts',
	'packages/strata-framework/cli/longCommand.ts',
	'packages/strata-framework/cli/openapi.ts',
	'packages/strata-framework/cli/resolveApp.ts',
	'packages/strata-framework/cli/runCli.ts',
	'packages/strata-framework/cli/serveEntry.ts',
	'packages/strata-framework/cli/spawnBun.ts',
	'src/bootstrap/application/compose.ts',
	'src/bootstrap/databaseCommands.ts',
	'src/bootstrap/metricsRoutes.ts',
	'src/bootstrap/testing/harness.ts',
	'src/core/lifecycle/gracefulShutdown.ts',
	'src/core/security/safeUrl.ts',
	'src/core/tracing/otel.ts',
];

const callersEnvironment = 'Take the environment from the caller (CLAUDE.md, checklist item 12).';

export default [
	includeIgnoreFile(gitignorePath, { gitignoreResolution: true }),
	globalIgnores([
		'**/docs/openapi.json',
		'**/sdk/typescript/client.ts',
		'packages/*/templates/',
		'tests/fixtures/',
		'.claude/',
	]),
	{
		files: ['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}'],
		languageOptions: { parser: oxcParser },
		plugins: { '@stylistic': stylistic },
		// `bun fmt` already lays out braces (1tbs, one statement per line); ESLint adds the two
		// rules it does not: braces around every block and blank lines between statements.
		rules: {
			curly: 'error',
			'@stylistic/padding-line-between-statements': [
				'error',
				{ blankLine: 'always', prev: 'import', next: '*' },
				{ blankLine: 'any', prev: 'import', next: 'import' },
				{ blankLine: 'always', prev: declarations, next: '*' },
				{ blankLine: 'always', prev: 'function', next: '*' },
				{ blankLine: 'always', prev: ['for', 'while', 'do'], next: '*' },
				{ blankLine: 'always', prev: '*', next: 'if' },
				{ blankLine: 'always', prev: 'if', next: '*' },
				{ blankLine: 'always', prev: '*', next: 'return' },
			],
		},
	},
	{
		files: ['src/{core,bootstrap}/**/*.{ts,tsx}', 'packages/strata-framework/cli/**/*.{ts,tsx}'],
		ignores: environmentReaders,
		rules: {
			'no-restricted-properties': [
				'error',
				{ object: 'process', property: 'env', message: callersEnvironment },
				{ object: 'Bun', property: 'env', message: callersEnvironment },
			],
			'no-restricted-imports': [
				'error',
				{
					paths: [
						...['process', 'node:process'].map((name) => ({
							name,
							importNames: ['env', 'default'],
							message: callersEnvironment,
						})),
						{ name: 'bun', importNames: ['env'], message: callersEnvironment },
					],
				},
			],
			'no-restricted-syntax': [
				'error',
				{
					selector: [
						'MemberExpression[object.type="MetaProperty"]:matches([property.name="env"], [property.value="env"])',
						'MemberExpression[property.name="env"][object.property.name=/^(process|Bun)$/]',
						'VariableDeclarator[id.type="Identifier"][init.name="process"]',
						'AssignmentExpression[right.name="process"]',
						'AssignmentPattern[right.name="process"]',
						'PropertyDefinition[value.name="process"]',
						'CallExpression[callee.name="require"][arguments.0.value=/^(node:)?process$/]',
						'ImportExpression[source.value=/^(node:)?process$/]',
					].join(', '),
					message: callersEnvironment,
				},
			],
		},
	},
];
