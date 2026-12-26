/** `--fields` as a generator receives it: parsed, then resolved against the application. */
import { type FieldSpec, isClientSet, parseFields, takeOption } from './fields.ts';
import { resolveFields, type SelfModel } from './relations.ts';

async function declaredFields(value: string, self?: SelfModel): Promise<FieldSpec[]> {
	const fields = parseFields(value, self?.key);

	if (fields.some(({ name, belongsTo }) => name === 'user_id' && !belongsTo)) {
		console.warn(
			'Warning: a request may set user_id to any account. For the signed-in user, declare user:belongsTo.',
		);
	}

	return resolveFields(fields, { self });
}

/** Request values are JSON, so a generated endpoint could never fill a required binary column. */
function assertRequestable(fields: readonly FieldSpec[], command: string): void {
	const binary = fields.find((spec) => spec.type === 'binary' && !spec.nullable);

	if (binary) {
		throw new Error(
			`${command} cannot accept the required binary field ${binary.name} in a request. Declare it binary? and write it in your own code.`,
		);
	}

	if (!fields.some(isClientSet)) {
		throw new Error(
			`${command} needs a field a request may set: user:belongsTo is the signed-in user.`,
		);
	}
}

export { assertRequestable, declaredFields, takeOption };
