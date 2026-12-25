import { pluralize } from '@getstrata/core/database/inflection';

import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { scaffoldChoices, toKebabCase, toPascalCase } from './utils';

/** What makes someone an administrator of the place a record lives in. */
function administrator(rls: boolean) {
	return rls
		? { name: 'isWorkspaceAdmin', from: '@getstrata/core/auth/membershipContext' }
		: { name: 'isGlobalAdmin', from: '@getstrata/core/auth/accessControl' };
}

/** The five actions, each allowed to administrators: one line per action to change. */
function policyActions(rls: boolean, collection = 'the resource', record = 'unknown'): string {
	const { name } = administrator(rls);

	return `  /** Collection routes: may this user list ${collection} at all? */
  override viewAny(user: AuthUser | null): boolean {
    return ${name}(user);
  }

  /** One loaded record. */
  override view(user: AuthUser | null, _resource: ${record}): boolean {
    return ${name}(user);
  }

  override create(user: AuthUser | null): boolean {
    return ${name}(user);
  }

  override update(user: AuthUser | null, _resource: ${record}): boolean {
    return ${name}(user);
  }

  override delete(user: AuthUser | null, _resource: ${record}): boolean {
    return ${name}(user);
  }
`;
}

/** The imports a policy with `policyActions` needs. */
function policyImports(rls: boolean): string {
	const { name, from } = administrator(rls);

	return `import { ${name} } from "${from}";
import type { AuthUser } from "@getstrata/core/auth/authContext";
import { Policy } from "@getstrata/core/auth/policy";`;
}

/** `resource` names one the class name does not give. */
function policyScaffold(
	groups: string[],
	className: string,
	resource: string | undefined,
	rls: boolean,
) {
	const content = `${policyImports(rls)}

class ${className} extends Policy {${
		resource === undefined ? '' : `\n  static resource = ${JSON.stringify(resource)};\n`
	}
${policyActions(rls)}}

export default ${className};
`;

	return {
		segments: ['src', 'policies', ...groups, `${className}.ts`],
		content,
		label: 'Policy',
	};
}

async function makePolicyCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:policy', args);

	const [input] = parsed;

	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Policy') ? name : `${name}Policy`;

	if (className === 'Policy') {
		throw new Error('make:policy requires a resource policy name, such as NotePolicy.');
	}

	const resource = pluralize(toKebabCase(name.replace(/Policy$/, '')));

	const rls = (await scaffoldChoices())?.tenancy === 'rls';

	const file = policyScaffold(parts.slice(0, -1), className, undefined, rls);

	const path = await writeScaffoldFile(file.segments, file.content, file.label);

	console.log(`Created policy: ${appRelativePath(path)}`);
	console.log(`It decides for "${resource}": a resource() route of that name asks it.`);
	console.log(
		`On other routes, use routePolicy(${className}, "viewAny") for a collection and recordPolicy(${className}, "view") for a bound record.`,
	);
}

export { makePolicyCommand, policyActions, policyImports, policyScaffold };
