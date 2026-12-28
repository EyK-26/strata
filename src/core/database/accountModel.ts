/** The model of `users`: its columns, how an account is found, and how its own columns change. */
import type { Model } from './model';
import { saveStoredModel } from './modelAccess.ts';
import { assignedValues } from './modelAttributes';
import {
	type AnyModelClass,
	type AuthoredModelClass,
	type ClassModelInstance,
	declareModel,
	field,
	type InferModelFields,
	type ModelFields,
} from './modelAuthoring';
import { modelStatics } from './modelFacade';
import { currentModelSession, getBindingPorts } from './ormInternal';
import type { ModelWriteValues } from './types';

/** The account columns are the framework's, so an application declares only its own. */
const ACCOUNT_FIELDS = Object.freeze({
	id: field.number(),
	name: field.string(),
	email: field.string(),
	email_lookup: field.string(),
	password: field.string(),
	is_admin: field.boolean(),
	is_active: field.boolean(),
	auth_version: field.number(),
	mfa_secret: field.nullable(field.string()),
	mfa_enabled: field.boolean(),
	mfa_recovery_codes: field.nullable(field.string()),
	mfa_last_totp_step: field.nullable(field.string()),
	session_valid_after: field.nullable(field.timestamp()),
	email_verified_at: field.nullable(field.timestamp()),
	created_at: field.timestamp(),
	updated_at: field.timestamp(),
});

const SECRET_COLUMNS = Object.freeze([
	'password',
	'email_lookup',
	'mfa_secret',
	'mfa_recovery_codes',
	'mfa_last_totp_step',
]);

/** The columns of `users` that the framework writes; the application's own are all others. */
type AccountColumn = keyof typeof ACCOUNT_FIELDS | 'workspace_ids';

function isAccountColumn(name: string): name is AccountColumn {
	return Object.hasOwn(ACCOUNT_FIELDS, name) || name === 'workspace_ids';
}

type AccountRow<F extends ModelFields> = InferModelFields<typeof ACCOUNT_FIELDS & F>;

/**
 * Values of the application's own columns. The type refuses a value for a column of the framework,
 * in any object. The call refuses a value for every name that `fields` does not declare.
 */
type ProfileValues<F extends ModelFields> = ModelWriteValues<InferModelFields<F>> & {
	readonly [Column in AccountColumn]?: never;
};

type AccountModelClass<F extends ModelFields> = AuthoredModelClass<
	AccountRow<F>,
	'id',
	Model<AccountRow<F>, 'id'>
> & {
	/**
	 * The account with this address in what the current scope can see, or null. The address is
	 * normalised as at sign-in, and found whether or not addresses are encrypted.
	 */
	findByEmail<C extends AnyModelClass>(
		this: C,
		email: string,
	): Promise<ClassModelInstance<C> | null>;
	/**
	 * Changes the application's own columns of one account, whatever `$fillable` says. In a
	 * workspace, which cannot `save()` an account, it also changes one that is no member there:
	 * whether the caller may change this account is for the application to check. It is a
	 * transaction of its own there, so await it before the next query. The changed record, or
	 * null when there is no such account.
	 */
	updateProfile<C extends AnyModelClass>(
		this: C,
		id: number,
		values: ProfileValues<F>,
	): Promise<ClassModelInstance<C> | null>;
};

/** The account model in the current scope, and how the application finds and writes its rows. */
function accountModel(account: AnyModelClass, method: string) {
	const facade = currentModelSession().model(account);

	const { accounts } = getBindingPorts(modelStatics(facade).binding);

	if (!accounts) {
		throw new TypeError(
			`${method} needs the account model that defineAuth of the application names.`,
		);
	}

	return { facade, accounts };
}

async function findAccountByEmail(account: AnyModelClass, email: string) {
	const { facade, accounts } = accountModel(account, 'findByEmail');

	// What a request did not send, or sent as something else, is nobody's address.
	if (typeof email !== 'string') {
		return null;
	}

	return facade.query().where(accounts.emailWhere(email)).first();
}

async function updateAccountProfile(
	account: AnyModelClass,
	own: readonly string[],
	id: number,
	values: object,
) {
	const { facade, accounts } = accountModel(account, 'updateProfile');

	const changes = assignedValues({ ...values });

	const others = Object.keys(changes).filter((name) => !own.includes(name));

	if (others.length > 0) {
		throw new TypeError(
			`updateProfile takes the fields given to defineAccountModel, not ${others.join(', ')}.`,
		);
	}

	// As for findByEmail: anything else is nobody's id.
	if (!Number.isInteger(id)) {
		return null;
	}

	const attributes = assignedValues(changes, modelStatics(facade).$casts);

	const { inAccount } = accounts;

	const write = async () => {
		const record = await currentModelSession().model(account).query().where({ id }).first();

		return record && saveStoredModel(record, attributes);
	};

	// A transaction of its own: nothing else that the caller has under way runs in the scope of the
	// account, and a failure restores the scope with the rest.
	return inAccount ? currentModelSession().transaction((tx) => inAccount(tx, id, write)) : write();
}

/** `fields` are the columns the application added to `users`. */
function defineAccountModel<F extends ModelFields = Record<never, never>>(options?: {
	readonly fields?: F;
}): AccountModelClass<F>;
function defineAccountModel({ fields = {} }: { readonly fields?: ModelFields } = {}): unknown {
	const own = Object.freeze(Object.keys(fields));

	const taken = Object.values(fields)
		.flatMap((declared) => declared.encrypted?.lookup ?? [])
		.concat(own)
		.filter(isAccountColumn);

	if (taken.length > 0) {
		throw new TypeError(`defineAccountModel already declares ${taken.join(', ')}.`);
	}

	const model = declareModel<typeof ACCOUNT_FIELDS & ModelFields, 'id'>(
		{
			table: 'users',
			fields: { ...ACCOUNT_FIELDS, ...fields },
			defaultOrderBy: { column: 'id', direction: 'ASC' },
		},
		SECRET_COLUMNS,
	);

	// Defaults a subclass may replace; the database sets the timestamps.
	Object.defineProperties(model, {
		findByEmail: {
			value: function findByEmail(this: AnyModelClass, email: string) {
				return findAccountByEmail(this, email);
			},
		},
		updateProfile: {
			value: function updateProfile(this: AnyModelClass, id: number, values: object) {
				return updateAccountProfile(this, own, id, values);
			},
		},
		$fillable: { value: Object.freeze(['name']) },
		$timestamps: { value: false },
	});

	return model;
}

export { defineAccountModel, isAccountColumn };
