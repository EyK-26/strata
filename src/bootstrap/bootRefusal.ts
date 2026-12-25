import { withoutSecrets } from '@getstrata/core/runtime/appEnv';

type Environment = Readonly<Record<string, string | undefined>>;

/** A boot refusal words what to fix itself; the code marks it for the CLI. */
export function bootRefusal(message: string, options?: ErrorOptions): TypeError {
	return Object.assign(new TypeError(message, options), { code: 'STRATA_BOOT_REFUSAL' });
}

function hide(error: unknown, environment: Environment, seen: Set<unknown>): void {
	if (!(error instanceof Error) || seen.has(error)) {
		return;
	}

	seen.add(error);

	for (const field of ['message', 'stack'] as const) {
		const text = error[field];

		if (typeof text === 'string') {
			// Bun's own build errors may not let their text change.
			Reflect.set(error, field, withoutSecrets(text, environment));
		}
	}

	hide(error.cause, environment, seen);

	if (error instanceof AggregateError) {
		for (const inner of error.errors) {
			hide(inner, environment, seen);
		}
	}
}

/**
 * `error` without the secrets of `environment` or URL passwords, in itself and in its causes. A
 * boot failure may quote what a module of the application threw.
 */
export function redacted<T>(error: T, environment: Environment): T {
	hide(error, environment, new Set());

	return error;
}
