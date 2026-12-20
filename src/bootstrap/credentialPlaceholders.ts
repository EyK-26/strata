/**
 * Secrets the generator writes into `.env.example`. They are long enough to
 * pass a length check, so production has to reject them by shape. Every
 * generated placeholder carries "change-me"; keep that convention.
 */
const PLACEHOLDER_SECRET_PATTERN = /change-me/i;

/** The generator reserves the change-me marker for credential values. */
const CREDENTIAL_SETTING = /^[A-Z0-9_]+_(?:SECRET|PASSWORD|TOKEN|PEPPER|KEY)$/;

const CONNECTION_SETTING = /^(?:[A-Z0-9_]+_)?(?:DATABASE|REDIS)_URL$/;

function connectionUsesPlaceholder(value: string): boolean {
	try {
		const url = new URL(value);

		return [url.username, url.password].some((credential) =>
			PLACEHOLDER_SECRET_PATTERN.test(decodeURIComponent(credential)),
		);
	} catch {
		// Structure is validated separately. A visibly unrotated credential is still reported.
		return PLACEHOLDER_SECRET_PATTERN.test(value);
	}
}

/** Validate supplied credentials too, including credentials meant for separately run commands. */
export function assertNoPlaceholderSecrets(
	env: Readonly<Record<string, string | undefined>>,
	declared: Readonly<Record<string, string>> = {},
): void {
	const unrotated = Object.entries({ ...env, ...declared })
		.filter(([name, value]) => {
			if (CONNECTION_SETTING.test(name)) {
				return connectionUsesPlaceholder(value?.trim() ?? '');
			}

			if (Object.hasOwn(declared, name)) {
				return (
					PLACEHOLDER_SECRET_PATTERN.test(value ?? '') || connectionUsesPlaceholder(value ?? '')
				);
			}

			return CREDENTIAL_SETTING.test(name) && PLACEHOLDER_SECRET_PATTERN.test(value ?? '');
		})
		.map(([name]) => name);

	if (unrotated.length > 0) {
		throw new Error(
			`Production startup blocked: replace the generated placeholder values for ${unrotated.join(', ')}.`,
		);
	}
}
