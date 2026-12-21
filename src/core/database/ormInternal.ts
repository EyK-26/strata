import { AsyncLocalStorage } from 'node:async_hooks';

import { createServiceToken } from '@getstrata/core/contracts/token';
import { PersistenceError } from '@getstrata/core/database/errors';

/** Source-private ORM capability transport. Never re-export from a package. */
import type { OwnedBoundary, OwnedExecution } from '../contracts/executionOwnership';
import {
	modelScopeSuppressed,
	selectedModelSession,
	suppressModelScope,
	withModelScope,
	withoutModelScope,
} from '../runtime/modelScope';

import type { BaseRepository } from './baseRepository';
import type {
	AnyModelDefinition,
	AnyRepositoryDefinition,
	BoundModel,
	ForceDeletedRow,
	ModelBinding,
	ModelDefinition,
	ModelObserver,
	ModelState,
	RepositoryAction,
	RepositoryBinding,
	RepositoryDefinition,
	RepositoryHooks,
} from './definitions';
import type { DatabaseConnectionOptions } from './driverPorts';
import type { Model } from './model';
import type { AnyModelClass, AuthoredModelClass } from './modelAuthoring';
import type { DatabaseSession } from './session';
import type { TransactionSession } from './transactionSession';

type Session = DatabaseSession | TransactionSession;

/** Structural copy of the execution envelope's `TenantRef`; database may not import contracts. */
type ExecutionTenantRef = Readonly<{ id: number }>;

interface BindingPorts<R extends object, K extends keyof R & string> {
	readonly app: object;
	readonly pool: object;
	readonly branch: object;
	readonly tenant: ExecutionTenantRef | undefined;
	/** The definition this binding was created from; see {@link getBindingPorts}. */
	readonly definition: RepositoryDefinition<R, K, BaseRepository<R, K>>;
	readonly hooks: RepositoryHooks<R, K> | undefined;
	readonly assertActive: () => void;
	readonly repository: <
		A extends object,
		B extends keyof A & string,
		T extends BaseRepository<A, B>,
	>(
		definition: RepositoryDefinition<A, B, T>,
	) => T;
	/** Erased definitions and classes (morph maps) resolve with caller-supplied types, like names. */
	readonly model: <A extends object, B extends keyof A & string, M extends Model<A, B>>(
		definition:
			| ModelDefinition<A, B, M>
			| AuthoredModelClass<A, B, M>
			| AnyModelDefinition
			| AnyModelClass
			| string,
	) => BoundModel<A, B, M>;
	readonly assertMutation: (action: RepositoryAction) => void;
	readonly mutation: <V>(
		action: RepositoryAction,
		work: (repository: BaseRepository<R, K>) => V | Promise<V>,
	) => Promise<V>;
	/** Force-deleted publications carry only the deleted key; every other action the full row. */
	readonly publish: (
		action: RepositoryAction,
		row: Readonly<R> | ForceDeletedRow<R, K>,
	) => Promise<void>;
	readonly registerRestore: (restore: () => undefined) => void;
	readonly mutate: <V>(entity: object, work: () => V | Promise<V>) => Promise<V>;
	readonly assertEditable: (entity: object) => void;
	readonly assertBindable: (entity: object) => void;
	readonly dehydrate:
		((values: Readonly<Partial<R>>) => Partial<R> | Promise<Partial<R>>) | undefined;
	readonly observers: readonly ModelObserver<unknown>[];
	/** The model's registered query scopes, each returning the query it was given, refined. */
	readonly scopes: readonly (<Query extends object>(query: Query) => Query)[];
	readonly construct:
		((state: ModelState<R>, source: Model<R, K> | undefined) => Model<R, K>) | undefined;
	readonly modelDefinition: AnyModelDefinition | undefined;
}

const portsKey: unique symbol = Symbol('database.binding.ports');

function attachBindingPorts<
	R extends object,
	K extends keyof R & string,
	B extends RepositoryBinding<R, K>,
>(binding: B, ports: BindingPorts<R, K>): B {
	Object.defineProperty(binding, portsKey, { value: ports });

	return Object.freeze(binding);
}

function getBindingPorts<R extends object, K extends keyof R & string>(
	binding: RepositoryBinding<R, K>,
): BindingPorts<R, K> {
	const ports = Object.getOwnPropertyDescriptor(binding, portsKey)?.value as
		BindingPorts<R, K> | undefined;

	if (!ports) {
		throw new TypeError('Unattached database binding.');
	}

	return ports;
}

/**
 * Re-attaches the row types that `BindingPorts.definition` erases. Invariant: callers pass
 * a definition read from the ports of a binding for `R`/`K` (ports are only attached from
 * that binding's own registered definition), so the narrowing restores the original type.
 * The registry erases rows to `Record<string, unknown>`; the definition carries no runtime
 * evidence of `R`, so this downcast is the single checked-by-construction boundary.
 */
function typedRepositoryDefinition<R extends object, K extends keyof R & string>(
	definition: AnyRepositoryDefinition,
): RepositoryDefinition<R, K, BaseRepository<R, K>> {
	return definition as RepositoryDefinition<R, K, BaseRepository<R, K>>;
}

/** Per-attached-binding state, not a mutable per-class or app-global association. */
function createMutationPorts(ownership: OwnedExecution, assertActive: () => void) {
	const active = new WeakMap<object, OwnedBoundary | undefined>();

	return {
		assertBindable(entity: object): void {
			if (active.has(entity)) {
				throw new TypeError('Cannot bind a mutating model.');
			}
		},
		assertEditable(entity: object): void {
			assertActive();

			if (active.has(entity)) {
				const boundary = active.get(entity);

				if (!boundary) {
					throw new TypeError('Model mutation is pending.');
				}

				boundary.assertWithin();
			}
		},
		mutate<V>(
			entity: object,
			run: <T>(work: () => T | Promise<T>) => Promise<T>,
			work: () => V | Promise<V>,
		): Promise<V> {
			assertActive();

			if (active.has(entity)) {
				throw new TypeError('Concurrent model mutation.');
			}

			active.set(entity, undefined);
			const promise = run(async () => {
				const joined = await ownership.joined((boundary) => {
					active.set(entity, boundary);

					return work();
				});

				if (!joined.body.ok) {
					throw joined.body.error;
				}

				return joined.body.value;
			});

			void promise.then(
				() => {
					active.delete(entity);
				},
				() => {
					active.delete(entity);
				},
			);

			return promise;
		},
	};
}

export type { BindingPorts, ModelBinding, Session };
export { attachBindingPorts, createMutationPorts, getBindingPorts, typedRepositoryDefinition };

interface SessionIdentity {
	readonly self: Session;
	readonly configuredPool: object;
	readonly transactional: boolean;
	readonly modelSelection: boolean;
	readonly tenant: ExecutionTenantRef | undefined;
	readonly signal: AbortSignal;
	readonly assertActive: () => void;
	readonly run: <T>(work: () => T | Promise<T>) => Promise<T>;
	readonly app: object;
	readonly execution: object;
	readonly pool: object;
}

/** Identities keyed by the session object they were attached to; never enumerable or forgeable. */
const sessionIdentities = new WeakMap<Session, SessionIdentity>();

function attachSessionIdentity(session: Session, identity: Omit<SessionIdentity, 'self'>): void {
	const existing = sessionIdentities.get(session);

	if (existing) {
		throw new TypeError(
			existing.execution === identity.execution
				? 'Session already attached.'
				: 'Session identity already attached.',
		);
	}

	sessionIdentities.set(session, Object.freeze({ ...identity, self: session }));
}

function matchingSession(expected: Session, selected: Session): SessionIdentity | undefined {
	const owner = sessionIdentities.get(expected);

	const candidate = sessionIdentities.get(selected);

	if (
		!owner ||
		!candidate ||
		owner.self !== expected ||
		candidate.self !== selected ||
		owner.app !== candidate.app ||
		owner.execution !== candidate.execution ||
		owner.pool !== candidate.pool
	) {
		return undefined;
	}

	return candidate;
}

/** Validate the selected facade and return whether it owns transaction authority. */
function assertSameSessionSelection(
	expected: Session,
	selected: Session,
	checkActive = false,
): boolean {
	const candidate = matchingSession(expected, selected);

	if (!candidate) {
		throw new TypeError(
			'Database policy selection belongs to a different application, execution or pool.',
		);
	}

	if (checkActive) {
		candidate.assertActive();
	}

	return candidate.transactional;
}

export { assertSameSessionSelection, attachSessionIdentity };

export { suppressModelScope };

/** Explicit selections require a genuine facade owned by the current execution and branch. */
export async function runSelectedModelSession<T>(
	session: Session,
	work: () => T | Promise<T>,
): Promise<T> {
	const identity = sessionIdentities.get(session);

	if (!identity?.modelSelection || identity.self !== session || modelScopeSuppressed()) {
		throw new PersistenceError('DATABASE_TRANSACTION_SCOPE');
	}

	identity.assertActive();

	if (typeof work !== 'function') {
		throw new TypeError('Model scope callback must be a function.');
	}

	return withModelScope(session, work);
}

/** An established policy may use explicit operations authority without selecting business models. */
export function runTenantModelScope<T>(session: TransactionSession, work: () => T | Promise<T>) {
	if (!sessionIdentities.get(session)?.modelSelection || modelScopeSuppressed()) {
		return suppressModelScope(work);
	}

	return runSelectedModelSession(session, work);
}

export function currentModelSession(): Session {
	const session = selectedModelSession();

	const identity = session && sessionIdentities.get(session);

	if (!session || !identity) {
		throw new Error('Queries require an active model scope. Use DB.run(database, work).');
	}

	identity.assertActive();

	return session;
}

/** Never silently redirect a model query to another connection inside a transaction. */
export function runTransactionModels<T>(
	child: TransactionSession,
	work: (tx: TransactionSession) => T | Promise<T>,
): T | Promise<T> {
	const parent = selectedModelSession();

	if (!parent) {
		return work(child);
	}

	if (!matchingSession(parent, child)) {
		return withoutModelScope(() => work(child));
	}

	return withModelScope(child, () => work(child));
}

interface SessionOwnerIdentity {
	readonly app: object;
	readonly configuredPool: object;
}

function ownedIdentity(
	owner: SessionOwnerIdentity,
	selected: Session,
	requireTransaction: boolean,
): SessionIdentity {
	const identity = sessionIdentities.get(selected);

	if (
		!identity ||
		identity.self !== selected ||
		identity.app !== owner.app ||
		identity.configuredPool !== owner.configuredPool ||
		(requireTransaction && !identity.transactional)
	) {
		throw new PersistenceError('DATABASE_TRANSACTION_SCOPE');
	}

	identity.assertActive();

	return identity;
}

function assertOwnedSession(
	owner: SessionOwnerIdentity,
	selected: Session,
	requireTransaction = false,
): Readonly<{ signal: AbortSignal; tenant: ExecutionTenantRef | undefined }> {
	const identity = ownedIdentity(owner, selected, requireTransaction);

	return Object.freeze({ signal: identity.signal, tenant: identity.tenant });
}

export type { SessionOwnerIdentity };
export { assertOwnedSession };

interface ConfiguredPoolIdentity {
	readonly max: number | undefined;
}

interface DatabaseOwnership {
	readonly app: object;
	readonly connections: Readonly<Record<string, ConfiguredPoolIdentity>>;
}

const DATABASE_OWNERSHIP_TOKEN = createServiceToken<DatabaseOwnership>('core.database.ownership');

function createDatabaseOwnership(
	config: Readonly<Record<string, DatabaseConnectionOptions>>,
): DatabaseOwnership {
	const connections: Record<string, ConfiguredPoolIdentity> = Object.create(null);

	for (const [name, options] of Object.entries(config)) {
		connections[name] = Object.freeze({
			max: options.max,
		});
	}

	return Object.freeze({ app: Object.freeze({}), connections: Object.freeze(connections) });
}

export type { ConfiguredPoolIdentity, DatabaseOwnership };
export { createDatabaseOwnership, DATABASE_OWNERSHIP_TOKEN };

interface TransactionLineage {
	readonly owner: SessionOwnerIdentity;
	readonly live: () => boolean;
	readonly parent: TransactionLineage | undefined;
}

const transactionLineage = new AsyncLocalStorage<TransactionLineage>();

/** Diagnostic denial only; this store never selects or revives persistence authority. */
function runWithTransactionLineage<T>(
	owner: SessionOwnerIdentity,
	live: () => boolean,
	invoke: () => T,
): T {
	return transactionLineage.run(
		{
			owner,
			live,
			parent: transactionLineage.getStore(),
		},
		invoke,
	);
}

function assertNoOwnedTransaction(
	owner: SessionOwnerIdentity,
	message:
		| 'Outbox coordination must run outside business transactions.'
		| 'SQL observations require an independent transaction.' = 'Outbox coordination must run outside business transactions.',
): void {
	for (let current = transactionLineage.getStore(); current; current = current.parent) {
		if (
			current.owner.app === owner.app &&
			current.owner.configuredPool === owner.configuredPool &&
			current.live()
		) {
			throw new Error(message);
		}
	}
}

function runOwnedSession<T>(
	owner: SessionOwnerIdentity,
	selected: Session,
	work: () => T | Promise<T>,
): Promise<T> {
	return ownedIdentity(owner, selected, false).run(work);
}

/** Bun infers these primitive bindings as SQL numbers or booleans, even in JSON columns. */
export class JsonScalarParameter {
	constructor(readonly value: number | boolean) {}
}

export { assertNoOwnedTransaction, runOwnedSession, runWithTransactionLineage };

/** A synchronous, one-use hint for a canonical built-in delegation, never ambient authority. */
const ormDelegations = new WeakSet<object>();

type OrmRun = <T>(work: () => T | Promise<T>) => Promise<T>;

function delegateOrmTerminal<A extends unknown[], V>(
	owner: object,
	actual: (...args: A) => V,
	canonical: unknown,
	...args: A
): V {
	if (actual !== canonical) {
		return actual.apply(owner, args);
	}

	ormDelegations.add(owner);
	try {
		return actual.apply(owner, args);
	} finally {
		ormDelegations.delete(owner);
	}
}

function ormTerminalRun(owner: object, run: OrmRun, assertActive: () => void): OrmRun {
	if (!ormDelegations.delete(owner)) {
		return run;
	}

	return (work) =>
		Promise.resolve().then(() => {
			assertActive();

			return work();
		});
}

export { delegateOrmTerminal, ormTerminalRun };

export {
	builtinModelConstructor,
	constructHydratedModel,
	takeHydrationState,
	withHydrationState,
} from './modelHydration';
