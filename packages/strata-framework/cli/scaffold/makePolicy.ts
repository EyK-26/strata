import { pluralize } from '#core/database/inflection';

import type { CommandInput, StrataAppConfig } from '../types.ts';

import type { FieldSpec } from './fields.ts';
import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile';
import { importedAs, scaffoldChoices, toKebabCase, toPascalCase } from './utils';

/** What makes someone an administrator of the place a record lives in. */
function administrator(workspaces: boolean): string {
	return workspaces ? 'isWorkspaceAdmin' : 'isGlobalAdmin';
}

const AUDIENCES = ['admins', 'users', 'owner'] as const;

/** Whom a generated policy lets act: administrators, every signed-in user, or a record's owner. */
type Audience = (typeof AUDIENCES)[number];

/** `--allow`, where `owner` needs the field that names one. */
function audience(value: unknown, fields: readonly FieldSpec[] = []): Audience {
	const allow = AUDIENCES.find((name) => name === value) ?? 'admins';

	if (allow === 'owner' && !fields.some((spec) => spec.owner)) {
		throw new Error(
			'--allow=owner needs the field that names the owner: add user:belongsTo:User to --fields.',
		);
	}

	return allow;
}

interface PolicyShape {
	readonly allow?: Audience;
	/** The column that holds the owner's id, for `allow: 'owner'`. */
	readonly ownerColumn?: string | undefined;
}

/** What a command that wrote a policy says about it. */
function policySummary(policy: string, allow: Audience, workspaces: boolean): string {
	const allowed = {
		admins: 'administrators',
		users: workspaces ? 'every member of the workspace' : 'every signed-in user',
		owner: 'each signed-in user their own records',
	}[allow];

	return `${policy} allows ${allowed} and refuses everyone else: change it to decide who else may act.`;
}

/** The five actions: one line per action to change. */
function policyActions(
	workspaces: boolean,
	record = 'unknown',
	{ allow = 'admins', ownerColumn }: PolicyShape = {},
): string {
	const anyone = allow === 'admins' ? `${administrator(workspaces)}(user)` : 'user !== null';

	const owns = allow === 'owner';

	const one = owns ? `user !== null && resource.get("${ownerColumn}") === user.id` : anyone;

	const resource = owns ? 'resource' : '_resource';

	return `  /** Collection routes: may this user list the resource at all? */
  override viewAny(user: AuthUser | null): boolean {
    return ${anyone};
  }

  /** One loaded record. */
  override view(user: AuthUser | null, ${resource}: ${record}): boolean {
    return ${one};
  }

  override create(user: AuthUser | null): boolean {
    return ${anyone};
  }

  override update(user: AuthUser | null, ${resource}: ${record}): boolean {
    return ${one};
  }

  override delete(user: AuthUser | null, ${resource}: ${record}): boolean {
    return ${one};
  }
`;
}

/** The imports a policy with `policyActions` needs. */
function policyImports(workspaces: boolean, { allow = 'admins' }: PolicyShape = {}): string {
	const name = allow === 'admins' ? `${administrator(workspaces)}, ` : '';

	return `import { type AuthUser, ${name}Policy } from "@getstrata/framework/auth";`;
}

/** `resource` names one the class name does not give. */
function policyScaffold(
	groups: string[],
	className: string,
	resource: string | undefined,
	workspaces: boolean,
	shape: PolicyShape & { readonly model?: Readonly<{ name: string; from: string }> } = {},
) {
	// An owner policy reads the record, so it names its model.
	const model = shape.allow === 'owner' ? shape.model : undefined;

	const imported =
		model && importedAs(model.name, ['AuthUser', 'Policy', administrator(workspaces)]);

	const imports = model ? `\nimport type { ${imported?.clause} } from ${model.from};` : '';

	const content = `${policyImports(workspaces, shape)}${imports}

class ${className} extends Policy {${
		resource === undefined ? '' : `\n  static resource = ${JSON.stringify(resource)};\n`
	}
${policyActions(workspaces, imported?.local, shape)}}

export default ${className};
`;

	return {
		segments: ['src', 'policies', ...groups, `${className}.ts`],
		content,
		label: 'Policy',
	};
}

async function run(_app: StrataAppConfig, { args }: CommandInput): Promise<void> {
	const parts = scaffoldNameParts(args.Name, 'make:policy').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Policy') ? name : `${name}Policy`;

	if (className === 'Policy') {
		throw new Error('make:policy requires a resource policy name, such as NotePolicy.');
	}

	const resource = pluralize(toKebabCase(name.replace(/Policy$/, '')));

	const workspaces = (await scaffoldChoices())?.workspaces === true;

	const file = policyScaffold(parts.slice(0, -1), className, undefined, workspaces);

	const path = await writeScaffoldFile(file.segments, file.content, file.label);

	console.log(`Created policy: ${appRelativePath(path)}`);
	console.log(`It decides for "${resource}": a resource() route of that name asks it.`);
	console.log(
		`On other routes: policy: { resource: "${resource}", action: "viewAny" } for a collection, or action "view" with model for one record.`,
	);
}

export type { Audience };
export { audience, run, policyScaffold, policySummary };
