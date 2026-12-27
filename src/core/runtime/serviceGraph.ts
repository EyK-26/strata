import type { ResourceSpec } from '../contracts/application';
import type { ServiceContainer } from '../contracts/container';
import { CORE_EXECUTION_CONTEXT_TOKEN } from '../contracts/executionContext';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '../contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '../contracts/executionOwnership';
import {
	aliasService,
	assertServicePayload,
	isServiceDeclaration,
	resourceService,
	type ResourceServiceDeclaration,
	service,
	type ServiceDeclaration,
	type ServiceLifetime,
	valueService,
} from '../contracts/services';
import {
	type AnyServiceToken,
	assertServiceToken,
	eraseServiceToken,
	serviceTokenKey,
	serviceTokenName,
} from '../contracts/token';

import type { ExecutionResourceTemplate, ResourceGroup, ResourceJournal } from './resourceJournal';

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

function field(record: unknown, name: string): unknown {
	if (record === null || typeof record !== 'object') {
		return fail('INVALID_DECLARATION');
	}

	const descriptor = Object.getOwnPropertyDescriptor(record, name);

	if (!descriptor || !('value' in descriptor)) {
		return fail('INVALID_DECLARATION');
	}

	return descriptor.value;
}

function declaration(input: unknown): ServiceDeclaration {
	const kind = field(input, 'kind');

	const token = field(input, 'token');

	assertServiceToken(token);
	const typed = eraseServiceToken(token);

	let normalized: ServiceDeclaration;

	if (kind === 'value') {
		if (field(input, 'lifetime') !== 'application') {
			return fail('INVALID_LIFETIME');
		}

		normalized = valueService(typed, field(input, 'value'));
	} else if (kind === 'alias') {
		const target = field(input, 'target');

		assertServiceToken(target);
		normalized = aliasService(typed, eraseServiceToken(target));
	} else {
		if (kind !== 'factory' && kind !== 'resource') {
			return fail('INVALID_DECLARATION');
		}

		const lifetime = field(input, 'lifetime');

		if (lifetime !== 'application' && lifetime !== 'execution') {
			return fail('INVALID_LIFETIME');
		}

		const tokens = field(input, 'dependencies');

		const create = field(input, 'create');

		if (!Array.isArray(tokens) || !isErasedFactory(create)) {
			return fail('INVALID_DECLARATION');
		}

		// The helpers below assert every element; erased tokens take no dependency values.
		const dependencies: readonly AnyServiceToken[] = tokens;

		if (kind === 'resource') {
			normalized = resourceService(typed, {
				lifetime,
				dependencies,
				// Erased payload: acquire() validates the descriptor's fields before using them.
				create: create as (...values: never[]) => ResourceSpec<unknown>,
			});
		} else {
			normalized = service(typed, { lifetime, dependencies, create });
		}
	}

	if (!isServiceDeclaration(input)) {
		return fail('INVALID_DECLARATION');
	}

	return normalized;
}

/** Any function can be called with no usable arguments and yields an unknown result. */
function isErasedFactory(value: unknown): value is (...values: never[]) => unknown {
	return typeof value === 'function';
}

function dependencies(item: ServiceDeclaration): readonly AnyServiceToken[] {
	if (item.kind === 'alias') {
		return [item.target];
	}

	return item.kind === 'factory' || item.kind === 'resource' ? item.dependencies : [];
}

/** Definitions and order only. ServiceContainer holds every initialized value. */
interface ServiceGraph {
	readonly resourceGroups: readonly ResourceGroup[];
	readonly executionResourceTemplates: readonly ExecutionResourceTemplate[];
	start(
		container: ServiceContainer,
		signal: AbortSignal,
		acquisition: ResourceAcquisition,
	): Promise<void>;
	startExecution(
		container: ServiceContainer,
		signal: AbortSignal,
		checkpoint: (() => void) | undefined,
		acquisition: ResourceAcquisition,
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

	const nodes = new Map<symbol, ServiceDeclaration>();

	for (const input of declarations) {
		const item = declaration(input);

		const key = serviceTokenKey(item.token);

		if (implicit.has(key)) {
			return fail('RESERVED_TOKEN', serviceTokenName(item.token));
		}

		if (nodes.has(key)) {
			return fail(
				'DUPLICATE_TOKEN',
				`${serviceTokenName(item.token)} is registered twice. The framework or another provider already declares it`,
			);
		}

		nodes.set(key, item);
	}

	const replaced = new Set<symbol>();

	for (const input of overrides) {
		const item = declaration(input);

		const key = serviceTokenKey(item.token);

		if (implicit.has(key)) {
			return fail('RESERVED_TOKEN', serviceTokenName(item.token));
		}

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

	const lifetimes = new Map<symbol, ServiceLifetime>([
		[serviceTokenKey(CORE_EXECUTION_CONTEXT_TOKEN), 'execution'],
		[serviceTokenKey(CORE_EXECUTION_OPERATIONS_TOKEN), 'execution'],
		[serviceTokenKey(CORE_EXECUTION_OWNERSHIP_TOKEN), 'execution'],
	]);

	// The lifetime an item takes once every dependency has one; undefined while it is blocked.
	const readyLifetime = (item: ServiceDeclaration): ServiceLifetime | undefined => {
		if (item.kind === 'alias') {
			// An alias's only dependency is its target, whose lifetime it inherits.
			return lifetimes.get(serviceTokenKey(item.target));
		}

		return dependencies(item).every((dependency) => lifetimes.has(serviceTokenKey(dependency)))
			? item.lifetime
			: undefined;
	};

	const takeReady = (): { item: ServiceDeclaration; lifetime: ServiceLifetime } | undefined => {
		for (const [index, item] of remaining.entries()) {
			const lifetime = readyLifetime(item);

			if (lifetime !== undefined) {
				remaining.splice(index, 1);

				return { item, lifetime };
			}
		}

		return undefined;
	};

	while (remaining.length > 0) {
		const ready = takeReady();

		if (!ready) {
			return fail(
				'CYCLE',
				`a dependency cycle blocks ${remaining.map((item) => serviceTokenName(item.token)).join(', ')}`,
			);
		}

		lifetimes.set(serviceTokenKey(ready.item.token), ready.lifetime);
		ordered.push(ready.item);
	}

	// Validate final lifetimes after aliases and overrides have been resolved.
	for (const item of ordered) {
		if (lifetimes.get(serviceTokenKey(item.token)) !== 'application') {
			continue;
		}

		const captive = dependencies(item).find(
			(dependency) => lifetimes.get(serviceTokenKey(dependency)) === 'execution',
		);

		if (captive !== undefined) {
			return fail(
				'CAPTIVE_DEPENDENCY',
				`application service ${serviceTokenName(item.token)} depends on execution service ${serviceTokenName(captive)}`,
			);
		}
	}

	Object.freeze(ordered);
	const backing = new Map<symbol, readonly symbol[]>();

	const resourceGroups: ResourceGroup[] = [];

	const executionResourceTemplates: ExecutionResourceTemplate[] = [];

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

			if (item.lifetime === 'application') {
				resourceGroups.push(group);
			} else {
				executionResourceTemplates.push(group);
			}

			steps.push({ item, group });
			closure.add(group.key);
		} else {
			steps.push({ item });
		}

		backing.set(serviceTokenKey(item.token), Object.freeze([...closure]));
	}

	Object.freeze(resourceGroups);
	Object.freeze(executionResourceTemplates);
	// Resolve lifetimes once. HTTP executions must not walk the application graph.
	const byLifetime = {
		application: steps.filter(
			({ item }) => lifetimes.get(serviceTokenKey(item.token)) === 'application',
		),
		execution: steps.filter(
			({ item }) => lifetimes.get(serviceTokenKey(item.token)) === 'execution',
		),
	};

	async function initialize(
		container: ServiceContainer,
		signal: AbortSignal,
		lifetime: ServiceLifetime,
		checkpoint: (() => void) | undefined,
		acquisition: ResourceAcquisition,
	): Promise<void> {
		const proceed = () => {
			checkpoint?.();
			signal.throwIfAborted();
		};

		// Eager sequential initialization stops at the first rejection; stage accounting relies on it.
		for (const step of byLifetime[lifetime]) {
			const { item } = step;

			proceed();

			const token = eraseServiceToken(item.token);

			if (item.kind === 'value') {
				container.set(token, item.value);
			} else if (item.kind === 'alias') {
				container.set(token, container.resolve(eraseServiceToken(item.target)));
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

				const value =
					step.group === undefined
						? await created
						: await acquisition.acquire(
								step.group,
								// Erased descriptor: acquire() validates its fields before opening.
								created as ResourceSpec<unknown>,
								signal,
								(payload) => {
									valueService(token, payload);
								},
								checkpoint,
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
		executionResourceTemplates,
		start: (container: ServiceContainer, signal: AbortSignal, acquisition: ResourceAcquisition) =>
			initialize(container, signal, 'application', undefined, acquisition),
		startExecution: (
			container: ServiceContainer,
			signal: AbortSignal,
			checkpoint: (() => void) | undefined,
			acquisition: ResourceAcquisition,
		) => initialize(container, signal, 'execution', checkpoint, acquisition),
	});
}

export type { ServiceGraph };
export { compileServiceGraph };
