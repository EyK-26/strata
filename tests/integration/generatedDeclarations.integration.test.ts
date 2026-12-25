import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { buildApplication, type defineApplication } from '../../src/bootstrap/application';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { writeSourceTsconfig } from '../helpers/sourceTsconfig';

const repository = resolve(import.meta.dir, '../..');

const commands: readonly (readonly string[])[] = [
	['make:model', 'Product', '--seeder', '--migration', '--controller', '--resource'],
	['make:command', 'Reports/Refresh'],
	['make:controller', 'Status'],
	['make:event', 'ProductCreated'],
	['make:exception', 'OutOfStock'],
	['make:factory', 'Product'],
	['make:job', 'RebuildCatalog'],
	['make:listener', 'SendReceipt', '--event', 'product.created'],
	['make:mail', 'Welcome'],
	['make:middleware', 'TraceRequest'],
	['make:migration', 'add_stock_to_products', '--fields=stock:integer?'],
	['make:module', 'billing-reports'],
	['make:notification', 'LowStock'],
	['make:observer', 'Product'],
	['make:policy', 'Product'],
	['make:provider', 'Clock'],
	['make:request', 'StoreProduct'],
	['make:resource', 'Order'],
	['make:resource', 'Gadget', '--crud', '--web'],
	['make:rule', 'Sku'],
	['make:seeder', 'Catalog'],
	['make:task', 'PruneCarts'],
	['make:test', 'Catalog'],
	['make:view', 'reports/summary'],
];

test('an application holding a file from every generator boots', async () => {
	const root = await mkdtemp(join(repository, 'node_modules/.cache/strata-every-make-'));

	const warnings = spyOn(console, 'warn').mockImplementation(() => {});

	try {
		await mkdir(join(root, 'resources/js'), { recursive: true });
		await mkdir(join(root, 'src/routes'), { recursive: true });
		for (const surface of ['api', 'web']) {
			await writeFile(
				join(root, `src/routes/${surface}.ts`),
				'import { defineRoutes } from "@getstrata/bootstrap/routes";\n\nexport default defineRoutes({});\n',
			);
		}

		await writeSourceTsconfig(join(root, 'tsconfig.json'));
		await writeFile(join(root, 'package.json'), '{"name":"every-make","type":"module"}');
		await writeFile(
			join(root, 'src/app.ts'),
			// Signed-in routes, which a generated module has, need accounts.
			`import { defineApplication } from '@getstrata/bootstrap/application';
import { defineAuth } from '@getstrata/bootstrap/auth/accounts';
import api from './routes/api.ts';
import web from './routes/web.ts';
import { User } from ${JSON.stringify(join(repository, 'tests/helpers/definedUser.ts'))};
export default defineApplication({
	name: 'every-make',
	frontend: 'react',
	auth: defineAuth({ model: User, guards: ['api'] } as never),
	routes: { api, web },
});
`,
		);

		for (const command of commands) {
			const run = Bun.spawnSync(
				[process.execPath, join(repository, 'packages/strata-cli/cli.ts'), ...command],
				{ cwd: root },
			);

			expect(`${command[0]} ${run.exitCode} ${run.stderr}`).toStartWith(`${command[0]} 0 `);
		}

		// A task is called from the schedule, as make:task says.
		await writeFile(
			join(root, 'src/schedule.ts'),
			`import { registerPruneCarts } from './schedule/PruneCarts';
export default registerPruneCarts;
`,
		);

		const { default: app } = (await import(join(root, 'src/app.ts'))) as {
			default: ReturnType<typeof defineApplication>;
		};

		const booted = await (
			await buildApplication(app, { root })
		).boot({
			environment: {
				APP_ENV: 'local',
				APP_DATABASE_URL: process.env.DATABASE_URL,
				SESSION_SECRET: 's'.repeat(48),
				TOKEN_HASH_PEPPER: 'p'.repeat(48),
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			},
		});

		try {
			const tasks = (await booted.schedule()).tasksList().map((task) => task.name);

			expect(tasks).toContain('prune-carts');
			expect(warnings).not.toHaveBeenCalled();
		} finally {
			await booted.context.dispose();
		}
	} finally {
		warnings.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
}, 60_000);
