import { pluralize } from '@getstrata/core/database/inflection';

import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { toKebabCase, toPascalCase } from './utils';

function policyScaffold(groups: string[], className: string) {
	const content = `import type { AuthUser } from "@getstrata/core/auth/authContext";
import { Policy } from "@getstrata/core/auth/policy";

class ${className} extends Policy {
  /** Collection routes: may this user list the resource at all? */
  override viewAny(_user: AuthUser | null): boolean {
    return false;
  }

  /** One loaded record. */
  override view(_user: AuthUser | null, _resource: unknown): boolean {
    return false;
  }

  override create(_user: AuthUser | null): boolean {
    return false;
  }

  override update(_user: AuthUser | null, _resource: unknown): boolean {
    return false;
  }

  override delete(_user: AuthUser | null, _resource: unknown): boolean {
    return false;
  }
}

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

	if (!parsed) {
		return;
	}

	const [input] = parsed;

	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Policy') ? name : `${name}Policy`;

	if (className === 'Policy') {
		throw new Error('make:policy requires a resource policy name, such as NotePolicy.');
	}

	const resource = pluralize(toKebabCase(name.replace(/Policy$/, '')));

	const file = policyScaffold(parts.slice(0, -1), className);

	const path = await writeScaffoldFile(file.segments, file.content, file.label);

	console.log(`Created policy: ${appRelativePath(path)}`);
	console.log(
		`Import ${className} in src/policies/register.ts and add to policies: "${resource}": new ${className}().`,
	);
	console.log(
		`Use routePolicy(policies, "${resource}", "viewAny") on collection routes and recordPolicy(policies, "${resource}", "view") on bound record routes.`,
	);
}

export { makePolicyCommand, policyScaffold };
