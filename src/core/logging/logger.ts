import { AsyncLocalStorage } from 'node:async_hooks';

import { currentRequestMeta } from '../http/requestMetaContext';
import { traceContextStorage } from '../tracing/traceContext';
import { currentWorkspace } from '../workspace/workspaceContext';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LogContext {
	requestId?: string;
	[key: string]: unknown;
}

interface LogWriter {
	debug(message: string, context?: LogContext): void;
	info(message: string, context?: LogContext): void;
	warn(message: string, context?: LogContext): void;
	error(message: string, context?: LogContext): void;
}

/** Completion means the sink accepted this line; an asynchronous sink must report backpressure. */
interface LogSink {
	write(line: string, level: LogLevel): void | Promise<void>;
	flush?(): void | Promise<void>;
	close?(): void | Promise<void>;
}

interface LoggerOptions {
	readonly level?: LogLevel;
	readonly sink?: LogSink;
	/** Enable only in development: arbitrary error text can contain application data. */
	readonly errorDetails?: boolean;
}

const levels: Readonly<Record<LogLevel, number>> = { debug: 0, info: 1, warn: 2, error: 3 };

const loggerContext = new AsyncLocalStorage<LogWriter>();

function runWithLogger<T>(logger: LogWriter, work: () => T): T {
	return logger === appLogger || loggerContext.getStore() === logger
		? work()
		: loggerContext.run(logger, work);
}

const consoleLogSink: LogSink = Object.freeze({
	write(line: string, level: LogLevel) {
		if (level === 'error') {
			console.error(line);
		} else {
			console.log(line);
		}
	},
});

/** Bun acknowledges each write before the owning buffer admits the next one to native output. */
const standardLogSink: LogSink = Object.freeze({
	async write(line: string, level: LogLevel) {
		try {
			await Bun.write(level === 'error' ? Bun.stderr : Bun.stdout, `${line}\n`);
		} catch (error) {
			// The reader closed the pipe: no one is left to deliver to, so nothing has failed.
			if (!(error instanceof Error && 'code' in error && error.code === 'EPIPE')) {
				throw error;
			}
		}
	},
});

const sensitive =
	/password|secret|token|authorization|cookie|credential|api.?key|session|payload|body|headers|email|address|useragent/i;

/** A name that holds a credential, with whatever stands before it: `STRIPE_SECRET_KEY`. */
const CREDENTIAL_NAME = /(?:password|passwd|secret|token|api[_-]?key)(?:s?$|[_-]|key$|value$)/i;

/**
 * A name, its separator and its value: quoted, quoted inside a quoted string, or bare. The
 * lookbehind starts a name only at the start of a word, which keeps a long line linear.
 */
const ASSIGNMENT =
	/(?<![\w-])([\w-]+)((?:\\*["'])?[ \t]*(?:=>|[:=])[ \t]*)("[^"\\\n]*(?:\\.[^"\\\n]*)*"?|'[^'\\\n]*(?:\\.[^'\\\n]*)*'?|\\+["'][^"'\\\n]*(?:\\+["'])?|(?:[^\s,;&"']|&(?![\w-]+=))+)/g;

/** An `Authorization` header or member, of any scheme. */
const AUTHORIZATION =
	/(authorization(?:\\*["'])?[ \t]*(?:=>|[:=])[ \t]*(?:\\*["'])?(?:[a-z][\w-]{0,30}[ \t]+)?)[^\s,;"'\\]+/gi;

function maskedAssignment(match: string, name: string, separator: string, value: string): string {
	if (!CREDENTIAL_NAME.test(name)) {
		return match;
	}

	const quote = /^\\*["']/.exec(value)?.[0] ?? '';

	const closing = quote && value.length > quote.length && value.endsWith(quote) ? quote : '';

	return `${name}${separator}${quote}[redacted]${closing}`;
}

/**
 * Masks the known forms of credentials: connection-URL passwords, `Authorization` values, bearer
 * values and assignments to names such as `password` or `client_secret`. It limits the result to
 * `maximum` characters.
 */
function maskSensitiveText(value: string, maximum = 1024): string {
	// The margin keeps a credential that straddles the limit whole while it is matched.
	return value
		.slice(0, maximum + 1024)
		.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@:]*:[^\s/@]+@/gi, '$1[redacted]@')
		.replace(/\b(Bearer|Basic)\s+[^\s,;"'\\]+/gi, '$1 [redacted]')
		.replace(AUTHORIZATION, '$1[redacted]')
		.replace(ASSIGNMENT, maskedAssignment)
		.slice(0, maximum);
}

function own(value: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);

	return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

/** Never execute accessors/toJSON, inspect native request objects, or traverse unbounded graphs. */
function serializeContext(context: LogContext, details: boolean): Record<string, unknown> {
	const seen = new WeakSet<object>();

	let remaining = 128;

	function visit(value: unknown, depth: number): unknown {
		if (depth > 4 || remaining-- <= 0) {
			return '[truncated]';
		}

		if (typeof value === 'string') {
			return maskSensitiveText(value);
		}

		if (typeof value === 'bigint') {
			return maskSensitiveText(value.toString());
		}

		if (value === null || typeof value === 'boolean') {
			return value;
		}

		if (typeof value === 'number') {
			return Number.isFinite(value) ? value : String(value);
		}

		if (typeof value !== 'object') {
			return undefined;
		}

		if (seen.has(value)) {
			return '[circular]';
		}

		seen.add(value);

		if (value instanceof Error) {
			const name = own(value, 'name') ?? own(Object.getPrototypeOf(value), 'name');

			const code = own(value, 'code');

			const result: Record<string, unknown> = {
				name:
					typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error',
				message:
					details && typeof own(value, 'message') === 'string'
						? maskSensitiveText(String(own(value, 'message')))
						: '[redacted]',
			};

			if (typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)) {
				result.code = code;
			}

			// A database driver's SQLSTATE (`errno`) names the failure class without data.
			const sqlState = own(value, 'errno');

			if (
				typeof code === 'string' &&
				code.startsWith('ERR_POSTGRES_') &&
				typeof sqlState === 'string' &&
				/^[0-9A-Z]{5}$/.test(sqlState)
			) {
				result.sqlState = sqlState;
			}

			// Schema object names, not values: still only where error details are enabled.
			if (details) {
				for (const key of ['constraint', 'table', 'column'] as const) {
					const name = own(value, key);

					if (typeof name === 'string' && name) {
						result[key] = maskSensitiveText(name, 128);
					}
				}
			}

			if (details && typeof own(value, 'stack') === 'string') {
				result.stack = maskSensitiveText(String(own(value, 'stack')), 4096);
			}

			const cause = own(value, 'cause');

			if (cause !== undefined) {
				result.cause = cause instanceof Error || details ? visit(cause, depth + 1) : '[redacted]';
			}

			if (value instanceof AggregateError) {
				const errors = own(value, 'errors');

				if (Array.isArray(errors)) {
					const length = own(errors, 'length');

					result.errors = Array.from(
						{ length: typeof length === 'number' ? Math.min(length, 32) : 0 },
						(_, index) => {
							const error = own(errors, String(index));

							return error instanceof Error || details ? visit(error, depth + 1) : '[redacted]';
						},
					);
				}
			}

			return result;
		}

		if (Array.isArray(value)) {
			const length = own(value, 'length');

			return Array.from(
				{ length: typeof length === 'number' ? Math.min(length, 32) : 0 },
				(_, index) => visit(own(value, String(index)), depth + 1),
			);
		}

		if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
			return '[redacted]';
		}

		const result: Record<string, unknown> = Object.create(null);

		for (const key of Object.keys(value).slice(0, 32)) {
			if (remaining <= 0) {
				break;
			}

			const field = own(value, key);

			const hidden =
				sensitive.test(key) ||
				(!details && /^(error|exception|stack|cause)$/i.test(key) && !(field instanceof Error));

			result[maskSensitiveText(key, 128)] = hidden ? '[redacted]' : visit(field, depth + 1);
		}

		return result;
	}

	const result = visit(context, 0);

	return result && typeof result === 'object' && !Array.isArray(result)
		? Object.fromEntries(Object.entries(result))
		: {};
}

class Logger implements LogWriter {
	private readonly level: LogLevel;
	private readonly sink: LogSink;
	private readonly details: boolean;
	private failures = 0;

	constructor(
		private readonly channel = 'app',
		options: LoggerOptions = {},
	) {
		this.level = options.level ?? 'debug';

		if (!Object.hasOwn(levels, this.level)) {
			throw new TypeError('Invalid log level.');
		}

		this.sink = options.sink ?? consoleLogSink;
		this.details = options.errorDetails ?? false;
	}

	get failedWrites(): number {
		return this.failures;
	}

	/** Only a built-in writer with its original method can prove that info is suppressed. */
	static suppressesInfo(writer: LogWriter): boolean {
		return (
			writer instanceof Logger && writer.info === builtinInfo && levels[writer.level] > levels.info
		);
	}

	private write(level: LogLevel, message: string, context: LogContext = {}): void {
		if (levels[level] < levels[this.level]) {
			return;
		}

		try {
			const meta = currentRequestMeta();

			const trace = traceContextStorage.getStore();

			const workspace = currentWorkspace();

			const fixed = {
				level,
				channel: maskSensitiveText(this.channel, 128),
				message: maskSensitiveText(message, 2048),
				timestamp: new Date().toISOString(),
				requestId:
					meta.requestId === undefined ? undefined : maskSensitiveText(meta.requestId, 200),
				traceId: trace ? maskSensitiveText(trace.traceId, 64) : undefined,
				spanId: trace ? maskSensitiveText(trace.spanId, 32) : undefined,
				workspaceId:
					workspace && Number.isSafeInteger(workspace.id)
						? workspace.id
						: meta.logCorrelation?.workspaceId,
				route:
					meta.routeTemplate === undefined ? undefined : maskSensitiveText(meta.routeTemplate, 512),
			};

			let line = JSON.stringify({ ...serializeContext(context, this.details), ...fixed });

			if (Buffer.byteLength(line) > 16_384) {
				line = JSON.stringify({
					truncated: true,
					...fixed,
					message: maskSensitiveText(fixed.message, 512),
					route: fixed.route === undefined ? undefined : maskSensitiveText(fixed.route, 256),
				});
			}

			const written = this.sink.write(line, level);

			if (written) {
				void Promise.resolve(written).catch(() => {
					this.failures++;
				});
			}
		} catch {
			this.failures++;
		}
	}

	debug(message: string, context?: LogContext): void {
		this.write('debug', message, context);
	}
	info(message: string, context?: LogContext): void {
		this.write('info', message, context);
	}
	warn(message: string, context?: LogContext): void {
		this.write('warn', message, context);
	}
	error(message: string, context?: LogContext): void {
		this.write('error', message, context);
	}
}

const fallbackLogger = new Logger('app');

const builtinInfo = Logger.prototype.info;

const appLogger: LogWriter = {
	debug: (message: string, context?: LogContext) =>
		(loggerContext.getStore() ?? fallbackLogger).debug(message, context),
	info: (message: string, context?: LogContext) =>
		(loggerContext.getStore() ?? fallbackLogger).info(message, context),
	warn: (message: string, context?: LogContext) =>
		(loggerContext.getStore() ?? fallbackLogger).warn(message, context),
	error: (message: string, context?: LogContext) =>
		(loggerContext.getStore() ?? fallbackLogger).error(message, context),
};

export type { LogContext, LogLevel, LogSink, LogWriter };
export { appLogger, Logger, maskSensitiveText, runWithLogger, standardLogSink };
export type { BufferedLogOptions } from './bufferedLogSink';
export { BufferedLogSink } from './bufferedLogSink';
