/**
 * Where a generated application starts. Scripts and end-to-end tests load it through this module,
 * so a change to the generated layout is made here.
 */
import { join, posix } from 'node:path';

import type {
	ApplicationBootOptions,
	BootMode,
	BootstrappedAppFor,
} from '@getstrata/bootstrap/application';

import { bootstrapOf } from '../packages/strata-cli/src/loadApplication.ts';
import type { BootstrapOptions } from '../src/bootstrap/application/compose.ts';

const APPLICATION_ENTRY = 'src/app.ts';

/** How a module in `directory`, relative to the application root, imports the entry. */
function applicationSpecifier(directory = '.'): string {
	const path = posix.relative(directory, APPLICATION_ENTRY);

	return path.startsWith('.') ? path : `./${path}`;
}

/** A boot, with the listener, the observers and the extra services a test gives it. */
type GeneratedBootOptions<M extends BootMode> = ApplicationBootOptions<M> &
	Pick<BootstrapOptions, 'server' | 'onConstructed' | 'services'>;

/**
 * A generated application composed in this process, with the framework it was installed with, so
 * that both share one instance. `accounts` and `accountServices` exist when it has auth.
 */
async function loadGeneratedApp(root: string) {
	const framework = await bootstrapOf(root);

	const { default: definition } = await import(join(root, APPLICATION_ENTRY));

	const application = await framework.buildApplication(definition, { root });

	const boot: <M extends BootMode = 'command'>(
		options?: GeneratedBootOptions<M>,
	) => Promise<BootstrappedAppFor<NoInfer<M>>> = application.boot;

	return { ...application, ...(definition.auth && framework.accountsOf(definition)), boot };
}

export { APPLICATION_ENTRY, applicationSpecifier, loadGeneratedApp };
