/**
 * Where a generated application starts. Scripts and end-to-end tests load it through this module,
 * so a change to the generated layout is made here.
 */
import { join, posix } from 'node:path';

import type {
	ApplicationBootOptions,
	ApplicationInput,
	BootMode,
	BootstrappedAppFor,
} from '#bootstrap/application';

import type { BootstrapOptions } from '../src/bootstrap/application/boot.ts';

const APPLICATION_ENTRY = 'src/app.ts';

/** How a module in `directory`, relative to the application root, imports the entry. */
function applicationSpecifier(directory = '.'): string {
	const path = posix.relative(directory, APPLICATION_ENTRY);

	return path.startsWith('.') ? path : `./${path}`;
}

/** Turn on `encryptEmail` in a generated application's auth configuration. */
async function encryptAccountEmails(root: string): Promise<void> {
	const path = join(root, 'src/config/auth.ts');

	const source = await Bun.file(path).text();

	const enabled = source.replace('encryptEmail: false,', 'encryptEmail: true,');

	if (enabled === source) {
		throw new Error('The generated auth configuration does not declare encryptEmail: false.');
	}

	await Bun.write(path, enabled);
}

/** A boot, with the listener and the observers a test gives it. */
type GeneratedBootOptions<M extends BootMode> = ApplicationBootOptions<M> &
	Pick<BootstrapOptions, 'server' | 'onConstructed'>;

/**
 * A generated application composed in this process, with the framework it was installed with, so
 * that both share one instance. `accounts` and `accountServices` exist when it has auth.
 * `overrides` replaces options of its definition.
 */
async function loadGeneratedApp(root: string, overrides?: Partial<ApplicationInput>) {
	const framework: typeof import('#bootstrap/application') = await import(
		Bun.resolveSync('#bootstrap/application', root)
	);

	const { default: declared } = await import(join(root, APPLICATION_ENTRY));

	const definition = overrides
		? framework.defineApplication({ ...declared, ...overrides })
		: declared;

	const application = await framework.buildApplication(definition, { root });

	const boot: <M extends BootMode = 'command'>(
		options?: GeneratedBootOptions<M>,
	) => Promise<BootstrappedAppFor<NoInfer<M>>> = application.boot;

	return { ...application, ...(definition.auth && framework.accountsOf(definition)), boot };
}

/**
 * Boots an application that installed the published package, in this process: with the public
 * `bootApplication` of its own copy of the framework.
 */
async function bootGeneratedApp<M extends BootMode = 'command'>(
	root: string,
	options: GeneratedBootOptions<M> = {},
): Promise<BootstrappedAppFor<M>> {
	const framework: typeof import('@getstrata/framework/application') = await import(
		Bun.resolveSync('@getstrata/framework/application', root)
	);

	const { default: definition } = await import(join(root, APPLICATION_ENTRY));

	return (await framework.bootApplication(definition, {
		...options,
		root,
	})) as BootstrappedAppFor<M>;
}

export {
	APPLICATION_ENTRY,
	bootGeneratedApp,
	applicationSpecifier,
	encryptAccountEmails,
	loadGeneratedApp,
};
