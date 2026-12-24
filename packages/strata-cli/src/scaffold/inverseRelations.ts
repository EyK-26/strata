/** The `hasMany` side of the relations a generator wrote, for the developer to add to the parent. */
import { join, relative, sep } from 'node:path';

import { pluralize } from '@getstrata/core/database/inflection';

import type { FieldSpec } from './fields.ts';
import { isImported } from './imports.ts';
import { tsString } from './literals.ts';
import { importPath } from './renderModel.ts';
import { toCamelCase, toKebabCase } from './utils.ts';

/**
 * Printed rather than written: the parent is the developer's file, and so is the child when a
 * migration adds the relation to a model that exists (`existing`).
 */
function printInverseRelations(
	className: string,
	segments: readonly string[],
	fields: readonly FieldSpec[] = [],
	{ existing = false } = {},
): void {
	const child = join(process.cwd(), ...segments);

	const plural = pluralize(toKebabCase(className).replaceAll('-', '_'));

	/** The files something is pasted into, and the imports already printed for them. */
	const pasted = new Set<string>();

	const imported = new Set<string>();

	const printImport = (file: string, name: string, from: string) => {
		const line = `  import { ${name} } from ${importPath(file, from)};`;

		if (!isImported(file, name) && !imported.has(`${file}:${name}`)) {
			imported.add(`${file}:${name}`);
			console.log(line);
		}
	};

	for (const spec of fields) {
		const { name, relation } = spec;

		if (!relation) {
			continue;
		}

		const { method, related } = relation;

		// A migration resolves its own table's model like any other.
		const self = relation.self || related.file === child;

		if (related.accountDirectory) {
			console.log(
				spec.nullable
					? `Deleting an account sets ${className}.${name} to null.`
					: `An account cannot be deleted while ${className}.${name} references it.`,
			);
		}

		// `posts` on Shop; `author_posts` on User, whose relation says which posts.
		const conventional = toCamelCase(related.className) === method;

		// Two self-references need two names, and only `parent` reads as `children`.
		const inverse =
			self && method === 'parent'
				? 'children'
				: toCamelCase(conventional && !self ? plural : `${toKebabCase(method)}_${plural}`);

		const path = relative(process.cwd(), related.file).split(sep).join('/');

		if (existing) {
			const own = relative(process.cwd(), child).split(sep).join('/');

			pasted.add(own);
			console.log(`For ${className}.${method}(), add to ${own}:`);

			if (!self) {
				printImport(child, related.className, related.file);
			}

			console.log(
				`  ${method}() { return this.belongsTo(${related.className}, ${tsString(name)}); }`,
			);
		}

		pasted.add(path);
		console.log(`For the other side of ${className}.${method}(), add to ${path}:`);

		if (!self) {
			printImport(related.file, className, child);
		}

		console.log(`  ${inverse}() { return this.hasMany(${className}, ${tsString(name)}); }`);
	}

	// Named files only: formatting the whole project would rewrite an applied migration.
	if (pasted.size) {
		console.log(`Then run: bun fmt ${[...pasted].join(' ')}`);
	}
}

export { printInverseRelations };
