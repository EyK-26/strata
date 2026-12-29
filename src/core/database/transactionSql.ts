import type { TransactionCharacteristics } from './driverPorts';

const isolations = new Set([
	'read uncommitted',
	'read committed',
	'repeatable read',
	'serializable',
]);

/** Characteristics belong to BEGIN, before workspace policy or business SQL runs. */
function transactionBeginSql(options: TransactionCharacteristics): string {
	const modes: string[] = [];

	if (options.isolation !== undefined) {
		if (!isolations.has(options.isolation)) {
			throw new TypeError('Invalid transaction isolation.');
		}

		modes.push(`ISOLATION LEVEL ${options.isolation.toUpperCase()}`);
	}

	if (options.readOnly !== undefined) {
		if (typeof options.readOnly !== 'boolean') {
			throw new TypeError('Invalid transaction readOnly option.');
		}

		modes.push(options.readOnly ? 'READ ONLY' : 'READ WRITE');
	}

	return modes.length ? `BEGIN ${modes.join(', ')}` : 'BEGIN';
}

function assertStatement(words: readonly string[]): void {
	const [first, second, third] = words;

	if (
		['BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE'].includes(
			first ?? '',
		) ||
		(first === 'PREPARE' && second === 'TRANSACTION') ||
		(first === 'SET' &&
			(second === 'TRANSACTION' ||
				(second === 'SESSION' && third === 'CHARACTERISTICS') ||
				['TRANSACTION_ISOLATION', 'TRANSACTION_READ_ONLY', 'TRANSACTION_DEFERRABLE'].includes(
					second === 'LOCAL' || second === 'SESSION' ? (third ?? '') : (second ?? ''),
				))) ||
		(first === 'RESET' &&
			['ALL', 'TRANSACTION_ISOLATION', 'TRANSACTION_READ_ONLY', 'TRANSACTION_DEFERRABLE'].includes(
				second ?? '',
			))
	) {
		throw new TypeError(
			'Raw transaction control is not allowed. Use transaction() and requestRollback().',
		);
	}
}

/** Scan statement boundaries, excluding SQL literals, quoted identifiers and nested comments. */
function scanStatements(sql: string, stringEscapes: boolean): void {
	let index = 0;

	let words: string[] = [];

	while (index < sql.length) {
		if (sql.startsWith('--', index)) {
			const end = sql.slice(index + 2).search(/[\r\n]/);

			index = end < 0 ? sql.length : index + 2 + end + 1;
			continue;
		}

		if (sql.startsWith('/*', index)) {
			let depth = 1;

			index += 2;

			while (index < sql.length && depth) {
				if (sql.startsWith('/*', index)) {
					depth++;
					index += 2;
				} else if (sql.startsWith('*/', index)) {
					depth--;
					index += 2;
				} else {
					index++;
				}
			}

			continue;
		}

		const character = sql[index];

		if (character === "'" || character === '"') {
			const quote = character;

			const escaped =
				quote === "'" &&
				(stringEscapes ||
					(/[eE]/.test(sql[index - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[index - 2] ?? '')));

			let identifier = '';

			index++;

			while (index < sql.length) {
				const current = sql[index++];

				if (current === quote) {
					if (sql[index] !== quote) {
						break;
					}

					index++;
				} else if (escaped && current === '\\') {
					index++;
				}

				identifier += current;
			}

			if (quote === '"' && words.length < 4) {
				words.push(identifier.toUpperCase());
			}

			continue;
		}

		if (character === '$') {
			const delimiter = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(
				sql.slice(index),
			)?.[0];

			if (delimiter) {
				const end = sql.indexOf(delimiter, index + delimiter.length);

				index = end < 0 ? sql.length : end + delimiter.length;
				continue;
			}
		}

		if (character === ';') {
			assertStatement(words);
			words = [];
			index++;
		} else if (/[A-Za-z_]/.test(character ?? '')) {
			const start = index++;

			while (/[A-Za-z0-9_$]/.test(sql[index] ?? '')) {
				index++;
			}

			if (words.length < 4) {
				words.push(sql.slice(start, index).toUpperCase());
			}
		} else {
			index++;
		}
	}

	assertStatement(words);
}

/**
 * A query without a semicolon is one statement, and no statement that starts like this controls a
 * transaction, so it needs no scan.
 */
const SINGLE_QUERY = /^[\t\n\r ]*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[^;]*$/i;

function assertBusinessTransactionSql(sql: string): void {
	if (SINGLE_QUERY.test(sql)) {
		return;
	}

	// Either PostgreSQL standard_conforming_strings setting must remain safe. Explicit
	// E-strings retain their backslash semantics in both scans.
	scanStatements(sql, false);

	if (sql.includes('\\')) {
		scanStatements(sql, true);
	}
}

export { assertBusinessTransactionSql, transactionBeginSql };
