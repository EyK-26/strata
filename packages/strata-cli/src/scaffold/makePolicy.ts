import { pluralize } from '@getstrata/core/database/inflection';

import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { toKebabCase, toPascalCase } from './utils';

/** `resource` names one the class name does not give. */
function policyScaffold(groups: string[], className: string, resource?: string) {
	const content = `import type { AuthUser } from "@getstrata/core/auth/authContext";
import { Policy } from "@getstrata/core/auth/policy";

class ${className} extends Policy {${
		resource === undefined ? '' : `\n  static resource = ${JSON.stringify(resource)};\n`
	}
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
	console.log(`It decides for "${resource}": a resource() route of that name asks it.`);
	console.log(
		`On other routes, use routePolicy(${className}, "viewAny") for a collection and recordPolicy(${className}, "view") for a bound record.`,
	);
}

export { makePolicyCommand, policyScaffold };
