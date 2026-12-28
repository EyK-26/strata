/**
 * Who a Stripe customer belongs to and what they are subscribed to: `services.billing`. The
 * owner is the current workspace in an application with workspaces and a user otherwise.
 */
import { currentAuthUser } from '#core/auth/authContext';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { DB } from '#core/database/model';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	NOT_A_MEMBER,
	UnauthorizedError,
} from '#core/errors/http';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { insideQueueJob } from '#core/queue/jobRunner';
import { selectedModelSession } from '#core/runtime/modelScope';
import { currentWorkspace } from '#core/workspace/workspaceContext';

export type SubscriptionStatus =
	| 'incomplete'
	| 'incomplete_expired'
	| 'trialing'
	| 'active'
	| 'past_due'
	| 'canceled'
	| 'unpaid'
	| 'paused';

export interface BillingSubscription {
	/** The plan the owner has now: `free` unless the status is active, trialing or past_due. */
	readonly plan: string;
	readonly status: SubscriptionStatus | 'none';
	/** When Stripe's current period ends. Informational: the status decides the plan. */
	readonly periodEnd: Date | null;
	readonly stripeSubscriptionId: string | null;
}

export interface BillingService {
	/**
	 * Links a Stripe customer to the current workspace, or without workspaces to `userId`,
	 * which defaults to the signed-in user. Linking the same pair again does nothing; a
	 * customer or an owner already linked to another one is refused with 409, and a request
	 * nobody signed in to with 401. Pass only an id your server got from Stripe, never one a
	 * request sent.
	 */
	linkCustomer(customerId: string, userId?: number): Promise<void>;
	/** The linked Stripe customer of the same owner, or `null`. */
	customer(userId?: number): Promise<string | null>;
	/** The subscription of the current workspace, or of `userId` or the signed-in user. */
	subscription(userId?: number): Promise<BillingSubscription>;
}

/** The statuses in which the owner has the plan of its price, the best first. */
export const ENTITLED_STATUSES: readonly string[] = ['active', 'trialing', 'past_due'];

export const STRIPE_CUSTOMER_ID = /^cus_[A-Za-z0-9]+$/u;

interface Owner {
	readonly column: 'workspace_id' | 'user_id';
	readonly id: number;
}

/** The user ids the `users` table can hold. */
function userKey(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

/** A request nobody signed in to. Jobs and commands are not one. */
function anonymousRequest(): boolean {
	return currentRequestMeta().request !== undefined && !insideQueueJob() && !currentAuthUser();
}

const signInFirst = () => new UnauthorizedError('Sign in to use billing.');

function resolveOwner(workspaces: boolean, userId: number | undefined): Owner {
	if (workspaces) {
		if (userId !== undefined) {
			throw new TypeError('The current workspace owns billing: pass no user id.');
		}

		const workspace = currentWorkspace();

		if (!workspace) {
			throw new Error(
				'Billing needs a current workspace: call it in a request, a workspace job, or withWorkspace(id, ...) in a command.',
			);
		}

		return { column: 'workspace_id', id: workspace.id };
	}

	if (userId !== undefined) {
		if (!userKey(userId)) {
			throw new TypeError('A billing user id is a positive integer.');
		}

		return { column: 'user_id', id: userId };
	}

	const id = Number(currentAuthUser()?.id);

	if (userKey(id)) {
		return { column: 'user_id', id };
	}

	if (anonymousRequest()) {
		throw signInFirst();
	}

	throw new TypeError('Billing needs a user: nobody is signed in, so pass a user id.');
}

export async function linkStripeCustomer(
	database: DatabaseSession | TransactionSession,
	{ column, id }: Owner,
	customerId: string,
): Promise<void> {
	await database.execute({
		text: `INSERT INTO stripe_customer (stripe_customer_id, ${column}) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
		params: [customerId, id],
	});

	const linked = await readOwnerCustomer(database, { column, id });

	if (linked !== customerId) {
		throw new ConflictError(
			linked
				? 'This owner already has another Stripe customer.'
				: 'This Stripe customer belongs to another owner.',
		);
	}
}

async function readOwnerCustomer(
	database: DatabaseSession | TransactionSession,
	{ column, id }: Owner,
): Promise<string | null> {
	const [linked] = await database.execute<{ stripe_customer_id: string }>({
		text: `SELECT stripe_customer_id FROM stripe_customer WHERE ${column} = $1`,
		params: [id],
	});

	return linked?.stripe_customer_id ?? null;
}

export async function readOwnerSubscription(
	database: DatabaseSession | TransactionSession,
	{ column, id }: Owner,
	plans: ReadonlyMap<string, string>,
): Promise<BillingSubscription> {
	// Among several subscriptions, one that gives a plan wins over an unfinished or ended one.
	const rows = await database.execute<{
		stripe_price_ids: string[];
		status: SubscriptionStatus;
		stripe_subscription_id: string;
		current_period_end: Date | null;
	}>({
		text: `SELECT s.stripe_price_ids, s.status, s.stripe_subscription_id, s.current_period_end
			FROM subscription s JOIN stripe_customer c ON c.stripe_customer_id = s.stripe_customer_id
			WHERE c.${column} = $1
			ORDER BY CASE WHEN s.status IN ('active', 'trialing') THEN 0
				WHEN s.status = 'past_due' THEN 1
				WHEN s.status IN ('canceled', 'incomplete_expired') THEN 3 ELSE 2 END,
				s.stripe_event_time DESC, s.id DESC`,
		params: [id],
	});

	const planOf = ({ status, stripe_price_ids: prices }: (typeof rows)[number]) =>
		(ENTITLED_STATUSES.includes(status) &&
			prices.map((price) => plans.get(price)).find((plan) => plan !== undefined)) ||
		'free';

	const row = rows.find((candidate) => planOf(candidate) !== 'free') ?? rows[0];

	return row
		? {
				plan: planOf(row),
				status: row.status,
				periodEnd: row.current_period_end,
				stripeSubscriptionId: row.stripe_subscription_id,
			}
		: { plan: 'free', status: 'none', periodEnd: null, stripeSubscriptionId: null };
}

export function createBillingService({
	enabled,
	workspaces,
	plans = {},
	invoke,
}: {
	readonly enabled: boolean;
	readonly workspaces: boolean;
	readonly plans?: Readonly<Record<string, string>>;
	readonly invoke: PersistenceInvocation;
}): BillingService {
	const planByPrice: ReadonlyMap<string, string> = new Map(Object.entries(plans));

	function owner(userId: number | undefined): Owner {
		if (!enabled) {
			throw new Error('Billing is off: set "billing" in defineApplication.');
		}

		return resolveOwner(workspaces, userId);
	}

	/** Joins the caller's database scope and transaction; opens its own where there is none. */
	function inScope<T>(
		{ id }: Owner,
		work: (database: TransactionSession) => Promise<T>,
	): Promise<T> {
		if (selectedModelSession()) {
			return DB.transaction(work);
		}

		return invoke(
			{ kind: 'command', ...(workspaces ? { workspace: { id } } : {}) },
			({ database, policy }) =>
				workspaces
					? policy.run(database, { kind: 'workspace', workspaceId: id }, work)
					: database.transaction(work),
		);
	}

	return Object.freeze<BillingService>({
		async linkCustomer(customerId, userId) {
			const selected = owner(userId);

			// A workspace owns billing whoever asks, so only its members may link it.
			if (workspaces && anonymousRequest()) {
				throw signInFirst();
			}

			const user = currentAuthUser();

			// A member always has a role; `auth: 'account'` also admits accounts that have none.
			if (workspaces && user && user.role === undefined && !insideQueueJob()) {
				throw new ForbiddenError(NOT_A_MEMBER);
			}

			if (
				typeof customerId !== 'string' ||
				customerId.length > 255 ||
				!STRIPE_CUSTOMER_ID.test(customerId)
			) {
				throw new BadRequestError('Invalid Stripe customer id.');
			}

			await inScope(selected, (database) => linkStripeCustomer(database, selected, customerId));
		},
		async customer(userId) {
			const selected = owner(userId);

			return inScope(selected, (database) => readOwnerCustomer(database, selected));
		},
		async subscription(userId) {
			const selected = owner(userId);

			return inScope(selected, (database) =>
				readOwnerSubscription(database, selected, planByPrice),
			);
		},
	});
}
