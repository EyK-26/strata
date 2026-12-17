import { postgresTransportCodes } from '../database/postgresCodes';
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

			if (typeof code === 'string' && safeCodes.has(code)) {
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
