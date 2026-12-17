import {
	isPostgresAuthenticationSqlState,
	postgresAuthenticationFailed,
	postgresServerError,
	postgresTransportCodes,
} from '../database/postgresCodes';
import { smtpFailure } from '../mail/smtpCodes';
import { redisTransportCodes } from '../queue/redisCodes';

const safeCodes = new Set([
	...Object.values(smtpFailure),
	...postgresTransportCodes,
	...redisTransportCodes,
	// Common socket, TLS and resolver errors shared by the native transports.
	'ECONNREFUSED',
	'ECONNRESET',
	'EPIPE',
	'ETIMEDOUT',
	'ENOTFOUND',
	'EAI_AGAIN',
	'EPROTO',
]);

/** Extract diagnostic codes without reading messages, invoking getters or iterating untrusted input. */
export function transportErrorCodes(error: unknown): string[] {
	const codes: string[] = [];

	const seen = new Set<object>();

	function visit(value: unknown, depth: number): void {
		if (!value || typeof value !== 'object' || depth >= 5 || seen.size >= 16 || seen.has(value)) {
			return;
		}

		seen.add(value);
		try {
			let descriptor = Object.getOwnPropertyDescriptor(value, 'code');

			if (!descriptor && Error.isError(value)) {
				const prototype = Object.getPrototypeOf(value);

				if (prototype) {
					descriptor = Object.getOwnPropertyDescriptor(prototype, 'code');
				}
			}

			const code: unknown = descriptor?.value;

			// A server error names no cause; its SQLSTATE class tells an authentication failure apart.
			if (
				code === postgresServerError &&
				isPostgresAuthenticationSqlState(Object.getOwnPropertyDescriptor(value, 'errno')?.value)
			) {
				codes.push(postgresAuthenticationFailed);
			} else if (typeof code === 'string' && safeCodes.has(code)) {
				codes.push(code);
			}

			visit(Object.getOwnPropertyDescriptor(value, 'cause')?.value, depth + 1);
			const errors: unknown = Object.getOwnPropertyDescriptor(value, 'errors')?.value;

			if (Array.isArray(errors)) {
				for (let i = 0; i < 16 && seen.size < 16; i++) {
					visit(Object.getOwnPropertyDescriptor(errors, i)?.value, depth + 1);
				}
			}
		} catch {
			// A proxy can reject reflection. Keep diagnostics from other observers.
		}
	}

	visit(error, 0);

	return codes;
}

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The class name of what was thrown, read without getters: an own or inherited `name` data
 * property of an Error. Anything else, or a name that is not a plain identifier, gives `Error`
 * (or `NonError` for a thrown value that is not an Error).
 */
export function safeErrorName(error: unknown): string {
	if (!Error.isError(error)) {
		return 'NonError';
	}

	try {
		for (
			let target: object | null = error;
			target !== null;
			target = Object.getPrototypeOf(target)
		) {
			const descriptor = Object.getOwnPropertyDescriptor(target, 'name');

			if (descriptor) {
				const name: unknown = descriptor.value;

				return typeof name === 'string' && SAFE_ERROR_NAME.test(name) ? name : 'Error';
			}
		}
	} catch {
		// A proxy can reject reflection.
	}

	return 'Error';
}

/** Log fields that classify a failure without its message, stack or data. */
export function failureDiagnostics(error: unknown): { errorName: string; codes: string[] } {
	return { errorName: safeErrorName(error), codes: transportErrorCodes(error) };
}
