/**
 * The framework's own boot steps. Each one publishes into the container of one boot: every
 * `register` runs during setup, then every `boot`. Applications declare services instead.
 */

import type { MutableAppDependencies } from '@getstrata/core/contracts/di';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';

import type { BootContainer } from './bootContainer';

interface AssemblyContext {
	readonly invoke: PersistenceInvocation;
	readonly container: BootContainer;
	dependencies: MutableAppDependencies;
	/** Register owned resources immediately; flush precedes close, each in reverse order. */
	onCleanup(handler: () => void | Promise<void>, phase?: 'drain' | 'flush' | 'close'): void;
}

interface AssemblyStep {
	readonly name: string;
	register?(context: AssemblyContext): void | Promise<void>;
	boot?(context: AssemblyContext): void | Promise<void>;
}

export type { AssemblyContext, AssemblyStep };
