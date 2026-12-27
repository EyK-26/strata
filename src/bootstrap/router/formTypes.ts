/** What a page may ask of a form, derived from the route declarations. Types only. */
import type {
	GroupDeclaration,
	ParamNames,
	ResourceDeclaration,
	RouteDeclaration,
	RouteRegistry,
	Routes,
} from './types';

type WriteVerb = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

type Values<Source> = Source extends abstract new () => {
	validate(request: Request): infer Result;
}
	? Awaited<Result>
	: Record<never, never>;

type InputOf<Options> = Options extends { readonly input: infer Class }
	? Values<Class>
	: Record<never, never>;

type RouteForm<Name extends string, Path extends string, Verbs, Options> = [
	Extract<Verbs, WriteVerb>,
] extends [never]
	? never
	: { name: Name; path: Path; input: InputOf<Options> };

interface ResourceWrites {
	store: '';
	update: '/:id';
	destroy: '/:id';
}

type ResourceInput<Declared, Action> = Declared extends { readonly input: infer Inputs }
	? Action extends keyof Inputs
		? Values<Inputs[Action]>
		: Record<never, never>
	: Record<never, never>;

type ResourceForms<Name extends string, Path extends string, Actions, Declared> = {
	[Action in keyof ResourceWrites]: Action extends Actions
		? {
				name: `${Name}.${Action}`;
				path: `${Path}${ResourceWrites[Action]}`;
				input: ResourceInput<Declared, Action>;
			}
		: never;
}[keyof ResourceWrites];

type ExtraForms<Name extends string, Path extends string, Declared> = Declared extends {
	readonly routes: infer Extra;
}
	? {
			[Key in keyof Extra & string]: Extra[Key] extends RouteDeclaration<
				infer Part,
				string,
				infer Options,
				infer Verbs
			>
				? RouteForm<`${Name}.${Key}`, `${Path}${Part}`, Verbs, Options>
				: never;
		}[keyof Extra & string]
	: never;

type FormEntries<Tree, Name extends string, Prefix extends string> = {
	[Key in keyof Tree & string]: Tree[Key] extends RouteDeclaration<
		infer Path,
		string,
		infer Options,
		infer Verbs
	>
		? RouteForm<`${Name}${Key}`, `${Prefix}${Path}`, Verbs, Options>
		: Tree[Key] extends ResourceDeclaration<infer Path, infer Actions, infer _Extra, infer Declared>
			? | ResourceForms<`${Name}${Key}`, `${Prefix}${Path}`, Actions, Declared>
				| ExtraForms<`${Name}${Key}`, `${Prefix}${Path}`, Declared>
			: Tree[Key] extends GroupDeclaration<infer Part, infer Nested>
				? FormEntries<Nested, `${Name}${Key}.`, `${Prefix}${Part}`>
				: never;
}[keyof Tree & string];

/** API routes speak JSON: a form names web routes. */
type WebEntries<Registry> = {
	[Key in keyof Registry & string]: Key extends 'api' | `api:${string}` | `${string}.api`
		? never
		: Registry[Key] extends Routes<infer Tree>
			? FormEntries<Tree, Key extends 'web' | `web:${string}` ? '' : `${Key}.`, ''>
			: never;
}[keyof Registry & string];

/** The account routes that write, which the account pages post to. */
type AccountForm<Name extends string, Path extends string, Fields extends string> = {
	name: Name;
	path: Path;
	input: Record<Fields, string>;
};

type AccountEntries =
	| AccountForm<'auth.login', '/login', 'email' | 'password'>
	| AccountForm<'auth.register', '/register', 'name' | 'email' | 'password'>
	| AccountForm<'auth.forgotPassword', '/forgot-password', 'email'>
	| AccountForm<'auth.resetPassword', '/reset-password', 'password'>
	| AccountForm<'auth.logout', '/logout', never>
	| AccountForm<'auth.acceptInvitation', '/invitation', never>
	| AccountForm<'auth.verification', '/email/verification-notification', never>
	| AccountForm<'auth.mfaChallenge', '/login/mfa', 'code'>
	| AccountForm<'auth.confirmPassword', '/confirm-password', 'password'>
	| AccountForm<'auth.mfa', '/account/mfa', 'setupToken' | 'code' | 'cancel'>
	| AccountForm<'auth.changeName', '/account', 'name'>
	| AccountForm<'auth.changeEmail', '/account/email', 'current_password' | 'email'>
	| AccountForm<'auth.changePassword', '/account/password', 'current_password' | 'password'>
	| AccountForm<'auth.members', '/members', 'email' | 'role'>;

type Forms = {
	[Entry in WebEntries<RouteRegistry> | AccountEntries as Entry['name']]: Entry;
};

type FormName = keyof Forms & string;

type FieldValue<Value> = [Value] extends [File]
	? File | null
	: [Value] extends [number]
		? number | ''
		: [Value] extends [boolean]
			? boolean
			: [Value] extends [readonly unknown[]]
				? string[]
				: string;

type FormFields<Name extends FormName> = {
	-readonly [Field in keyof Forms[Name]['input']]-?: FieldValue<
		NonNullable<Forms[Name]['input'][Field]>
	>;
};

/** `{ params }`, required exactly when the path of the route has parameters. */
type FormOptions<Name extends FormName> = Name extends FormName
	? [ParamNames<Forms[Name]['path']>] extends [never]
		? [options?: { readonly params?: never }]
		: [
				options: {
					readonly params: Readonly<Record<ParamNames<Forms[Name]['path']>, string | number>>;
				},
			]
	: never;

export type { FormFields, FormName, FormOptions };
