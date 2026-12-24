/** `--fields` as a generator receives it: parsed, then resolved against the application. */
import { type FieldSpec, parseFields, takeOption } from './fields.ts';
import { resolveFields, type SelfModel } from './relations.ts';

async function declaredFields(value: string, self?: SelfModel): Promise<FieldSpec[]> {
	return resolveFields(parseFields(value), { self });
}

/** Request values are JSON, so a generated endpoint could never fill a required binary column. */
function assertRequestable(fields: readonly FieldSpec[], command: string): void {
	const binary = fields.find((spec) => spec.type === 'binary' && !spec.nullable);

	if (binary) {
		throw new Error(
			`${command} cannot accept the required binary field ${binary.name} in a request. Declare it binary? and write it in your own code.`,
		);
	}
}

export { assertRequestable, declaredFields, takeOption };
