import { ValidationError } from '#core/errors/http';
import type { ValidationRule } from '#core/validation/rules';

export const MIN_NEW_PASSWORD_CODE_POINTS = 8;

export const MAX_NEW_PASSWORD_BYTES = 256;

export const MAX_PASSWORD_PROOF_CODE_POINTS = 1024;

function passwordRule(
	required: boolean,
	schema: NonNullable<ValidationRule['schema']>,
	check: (field: string, value: string) => string | undefined,
) {
	const rule: ValidationRule = (field, value) => {
		if (value === undefined || value === null) {
			return required ? `"${field}" is required.` : undefined;
		}

		if (value === '') {
			return `"${field}" is required.`;
		}

		if (typeof value !== 'string') {
			return `"${field}" must be a string.`;
		}

		if (value.includes('\0')) {
			return `"${field}" must not contain a NUL character.`;
		}

		if (!value.isWellFormed()) {
			return `"${field}" must be well-formed Unicode.`;
		}

		return check(field, value);
	};

	return Object.assign(rule, {
		valueKind: 'string' as const,
		normalize: (value: unknown) => (typeof value === 'string' ? value : undefined),
		schema: { type: 'string', format: 'password', ...schema },
	});
}

const proofSchema = { minLength: 1, maxLength: MAX_PASSWORD_PROOF_CODE_POINTS };

function checkProof(field: string, value: string): string | undefined {
	if (
		value.length > MAX_PASSWORD_PROOF_CODE_POINTS &&
		(value.length > 2 * MAX_PASSWORD_PROOF_CODE_POINTS ||
			[...value].length > MAX_PASSWORD_PROOF_CODE_POINTS)
	) {
		return `"${field}" must be at most ${MAX_PASSWORD_PROOF_CODE_POINTS} characters.`;
	}

	return undefined;
}

export const passwordProofRule = Object.assign(passwordRule(true, proofSchema, checkProof), {
	required: true as const,
});

export const optionalPasswordProofRule = passwordRule(false, proofSchema, checkProof);

export const newPasswordRule = Object.assign(
	passwordRule(
		true,
		{
			minLength: MIN_NEW_PASSWORD_CODE_POINTS,
			maxLength: MAX_NEW_PASSWORD_BYTES,
			pattern: '\\S',
			description: `Use a password with at least ${MIN_NEW_PASSWORD_CODE_POINTS} Unicode code points, at most ${MAX_NEW_PASSWORD_BYTES} UTF-8 bytes, and at least one non-whitespace character.`,
		},
		(_field, value) => {
			if (Buffer.byteLength(value, 'utf8') > MAX_NEW_PASSWORD_BYTES) {
				return 'Use a shorter password.';
			}

			if (value.trim() === '' || [...value].length < MIN_NEW_PASSWORD_CODE_POINTS) {
				return `Use at least ${MIN_NEW_PASSWORD_CODE_POINTS} characters.`;
			}

			return undefined;
		},
	),
	{ required: true as const },
);

export function isNewPassword(value: unknown): value is string {
	return newPasswordRule('password', value, {}) === undefined;
}

export function assertNewPassword(value: string): void {
	const error = newPasswordRule('password', value, {});

	if (error !== undefined) {
		throw new ValidationError('The given data was invalid.', { password: [error] });
	}
}

export function isPasswordProof(value: unknown): value is string {
	return passwordProofRule('password', value, {}) === undefined;
}
