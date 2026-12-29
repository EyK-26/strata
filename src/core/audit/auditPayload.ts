import { storableText } from '../database/storableText';

const SENSITIVE_KEY = /password|secret|token|authorization|cookie|credential|private.?key/i;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Copy JSON data only; never execute payload accessors or retain caller-owned objects. */
function redactAuditPayload(
	payload: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
	const active = new Set<object>();

	let nodes = 0;

	const copy = (value: unknown, depth: number): unknown => {
		if (++nodes > 10000) {
			throw new TypeError('Audit payload contains too many values.');
		}

		if (typeof value === 'string') {
			return storableText(value);
		}

		if (value === null || typeof value === 'boolean') {
			return value;
		}

		if (typeof value === 'number' && Number.isFinite(value)) {
			return value;
		}

		if (typeof value !== 'object' || depth > 20 || active.has(value)) {
			throw new TypeError('Audit payload must contain bounded JSON data.');
		}

		const prototype = Object.getPrototypeOf(value);

		if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
			throw new TypeError('Audit payload must contain plain JSON data.');
		}

		if (Array.isArray(value) && Object.keys(value).length !== value.length) {
			throw new TypeError('Audit arrays must be dense JSON arrays.');
		}

		active.add(value);
		try {
			const entries: [string, unknown][] = [];

			for (const key of Object.keys(value)) {
				if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) {
					throw new TypeError('Audit arrays must contain indexed values only.');
				}

				const descriptor = Object.getOwnPropertyDescriptor(value, key);

				if (!descriptor || !('value' in descriptor)) {
					throw new TypeError('Audit payload must contain own data fields.');
				}

				entries.push([
					storableText(key),
					SENSITIVE_KEY.test(key) ? '[REDACTED]' : copy(descriptor.value, depth + 1),
				]);
			}

			return Array.isArray(value) ? entries.map(([, item]) => item) : Object.fromEntries(entries);
		} finally {
			active.delete(value);
		}
	};

	const result = copy(payload, 0);

	if (!isRecord(result)) {
		throw new TypeError('Audit payload must be a JSON object.');
	}

	return result;
}

export { redactAuditPayload };
