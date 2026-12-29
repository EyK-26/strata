import type { ResourceSpec } from '../contracts/application';
import type { ServiceContainer } from '../contracts/container';
import { CORE_EXECUTION_CONTEXT_TOKEN } from '../contracts/executionContext';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '../contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '../contracts/executionOwnership';
import {
	assertServicePayload,
	isServiceDeclaration,
	type ResourceServiceDeclaration,
	type ServiceDeclaration,
	type ServiceLifetime,
	valueService,
} from '../contracts/services';
import {
	type AnyServiceToken,
	eraseServiceToken,
	serviceTokenKey,
	serviceTokenName,
} from '../contracts/token';

import type { ResourceGroup, ResourceJournal } from './resourceJournal';

type ResourceAcquisition = Pick<ResourceJournal, 'acquire'>;

class ServiceGraphError extends Error {
	constructor(
		readonly code: string,
		detail?: string,
	) {
		super(detail === undefined ? code : `${code}: ${detail}`);
	}
}

function fail(code: string, detail?: string): never {
	throw new ServiceGraphError(`SERVICE_GRAPH_${code}`, detail);
}

function dependencies(item: ServiceDeclaration): readonly AnyServiceToken[] {
	return item.kind === 'value' ? [] : item.dependencies;
}

/** A resource and a value belong to the application; only a factory can belong to an execution. */
function lifetimeOf(item: ServiceDeclaration): ServiceLifetime {
	return item.kind === 'factory' ? item.lifetime : 'application';
}

/** Definitions and order only. ServiceContainer holds every initialized value. */
interface ServiceGraph {
	readonly resourceGroups: readonly ResourceGroup[];
	start(
		container: ServiceContainer,
		signal: AbortSignal,
		acquisition: ResourceAcquisition,
	): Promise<void>;
	startExecution(
		container: ServiceContainer,
		signal: AbortSignal,
		checkpoint: () => void,
	): Promise<void>;
}

/** A resource declaration always carries the group that owns its acquisition. */
type InitializationStep =
	| { readonly item: ResourceServiceDeclaration; readonly group: ResourceGroup }
	| {
			readonly item: Exclude<ServiceDeclaration, ResourceServiceDeclaration>;
			readonly group?: undefined;
	  };

function compileServiceGraph(
	declarations: readonly ServiceDeclaration[] = [],
	overrides: readonly ServiceDeclaration[] = [],
): ServiceGraph {
	if (!Array.isArray(declarations) || !Array.isArray(overrides)) {
		return fail('INVALID_DECLARATION');
	}

	const implicit = new Set([
		serviceTokenKey(CORE_EXECUTION_CONTEXT_TOKEN),
		serviceTokenKey(CORE_EXECUTION_OPERATIONS_TOKEN),
		serviceTokenKey(CORE_EXECUTION_OWNERSHIP_TOKEN),
	]);

	const admittedKey = (item: ServiceDeclaration): symbol => {
		if (!isServiceDeclaration(item)) {
			return fail('INVALID_DECLARATION');
		}

		const key = serviceTokenKey(item.token);

		return implicit.has(key) ? fail('RESERVED_TOKEN', serviceTokenName(item.token)) : key;
	};

	const nodes = new Map<symbol, ServiceDeclaration>();

	for (const item of declarations) {
		const key = admittedKey(item);

		if (nodes.has(key)) {
			return fail(
				'DUPLICATE_TOKEN',
				`${serviceTokenName(item.token)} is registered twice. The framework or another provider already declares it`,
			);
		}

		nodes.set(key, item);
	}

	const replaced = new Set<symbol>();

	for (const item of overrides) {
		const key = admittedKey(item);

		if (!nodes.has(key)) {
			return fail(
				'UNKNOWN_OVERRIDE',
				`${serviceTokenName(item.token)} is overridden, but no service registers it`,
			);
		}

		if (replaced.has(key)) {
			return fail('DUPLICATE_OVERRIDE', `${serviceTokenName(item.token)} is overridden twice`);
		}

		replaced.add(key);
		nodes.set(key, item);
	}

	for (const item of nodes.values()) {
		for (const dependency of dependencies(item)) {
			if (!implicit.has(serviceTokenKey(dependency)) && !nodes.has(serviceTokenKey(dependency))) {
				return fail(
					'MISSING_DEPENDENCY',
					`${serviceTokenName(item.token)} needs ${serviceTokenName(dependency)}, which no service registers`,
				);
			}
		}
	}

	const remaining = [...nodes.values()];

	const ordered: ServiceDeclaration[] = [];

	const lifetimes = new Map<symbol, ServiceLifetime>(
		[...implicit].map((key) => [key, 'execution']),
	);

	while (remaining.length > 0) {
		const index = remaining.findIndex((item) =>
			dependencies(item).every((dependency) => lifetimes.has(serviceTokenKey(dependency))),
		);

		const [item] = index < 0 ? [] : remaining.splice(index, 1);

		if (!item) {
			return fail(
				'CYCLE',
				`a dependency cycle blocks ${remaining.map(({ token }) => serviceTokenName(token)).join(', ')}`,
			);
		}

		const lifetime = lifetimeOf(item);

		const captive =
			lifetime === 'application' &&
			dependencies(item).find(
				(dependency) => lifetimes.get(serviceTokenKey(dependency)) === 'execution',
			);

		if (captive) {
			return fail(
				'CAPTIVE_DEPENDENCY',
				`application service ${serviceTokenName(item.token)} depends on execution service ${serviceTokenName(captive)}`,
			);
		}

		lifetimes.set(serviceTokenKey(item.token), lifetime);
		ordered.push(item);
	}

	Object.freeze(ordered);
	const backing = new Map<symbol, readonly symbol[]>();

	const resourceGroups: ResourceGroup[] = [];

	const steps: InitializationStep[] = [];

	for (const item of ordered) {
		const closure = new Set<symbol>();

		for (const dependency of dependencies(item)) {
			for (const key of backing.get(serviceTokenKey(dependency)) ?? []) {
				closure.add(key);
			}
		}

		if (item.kind === 'resource') {
			const group: ResourceGroup = Object.freeze({
				key: Symbol(),
				name: serviceTokenName(item.token),
				requires: Object.freeze([...closure]),
			});

			resourceGroups.push(group);
			steps.push({ item, group });
			closure.add(group.key);
		} else {
			steps.push({ item });
		}

		backing.set(serviceTokenKey(item.token), Object.freeze([...closure]));
	}

	Object.freeze(resourceGroups);
	// Resolve lifetimes once. HTTP executions must not walk the application graph.
	const byLifetime = {
		application: steps.filter(({ item }) => lifetimeOf(item) === 'application'),
		execution: steps.filter(({ item }) => lifetimeOf(item) === 'execution'),
	};

	async function initialize(
		container: ServiceContainer,
		signal: AbortSignal,
		lifetime: ServiceLifetime,
		checkpoint?: () => void,
		acquisition?: ResourceAcquisition,
	): Promise<void> {
		const proceed = () => {
			checkpoint?.();
			signal.throwIfAborted();
		};

		// One after the other: the first failure ends the initialization.
		for (const step of byLifetime[lifetime]) {
			const { item } = step;

			proceed();

			const token = eraseServiceToken(item.token);

			if (item.kind === 'value') {
				container.set(token, item.value);
			} else {
				// No factory runs in the caller's own turn: a cancellation made there still prevents it.
				await undefined;
				proceed();

				const values = item.dependencies.map((dependency) =>
					container.resolve(eraseServiceToken(dependency)),
				);

				// Erased signature: values were resolved from the declared dependency tuple.
				const created = (item.create as (...values: unknown[]) => unknown)(...values);

				// Descriptor assembly may itself cancel startup. No new admission follows it. A plain
				// factory is running by now, so it is awaited before anything it uses can close.
				if (step.group !== undefined) {
					proceed();
				}

				// Resources belong to the application, whose start brings the journal that owns them.
				const value =
					step.group === undefined || acquisition === undefined
						? await created
						: await acquisition.acquire(
								step.group,
								// Erased descriptor: acquire() validates its fields before opening.
								created as ResourceSpec<unknown>,
								signal,
								(payload) => {
									valueService(token, payload);
								},
							);

				proceed();
				assertServicePayload(value);
				// Payload reflection may cancel initialization or cross its execution deadline.
				proceed();
				container.set(token, value);
			}
		}

		proceed();
		container.seal();
	}

	return Object.freeze({
		resourceGroups,
		start: (container: ServiceContainer, signal: AbortSignal, acquisition: ResourceAcquisition) =>
			initialize(container, signal, 'application', undefined, acquisition),
		startExecution: (container: ServiceContainer, signal: AbortSignal, checkpoint: () => void) =>
			initialize(container, signal, 'execution', checkpoint),
	});
}

export type { ServiceGraph };
export { compileServiceGraph };
