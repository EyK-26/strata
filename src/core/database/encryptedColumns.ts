/**
 * Columns stored as ciphertext. One {@link TableCipher} is bound to a table definition, so every
 * statement and row of that table goes through it: writes are sealed, rows are opened, and an
 * equality predicate becomes a match on the lookup column.
 */
import { type FieldEncryptionKeyring, normalizeEmail } from '../crypto/fieldEncryption';

import { QueryInputError } from './errors';
import { op, queryOperands } from './queryExpression.ts';
import type { QueryOptions, QueryWhere } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

/** What a model or table declares about one encrypted column. */
interface EncryptedColumn {
	/** A column that holds a keyed hash of the value, for equality filters and unique indexes. */
	readonly lookup?: string;
	/** Applied to a value before it is stored or looked up. */
	readonly normalize?: (value: string) => string;
}

type EncryptedColumns = Readonly<Record<string, EncryptedColumn>>;

/** `users.email` of an application that encrypts account addresses. */
const ACCOUNT_EMAIL_COLUMN: EncryptedColumn = Object.freeze({
	lookup: 'email_lookup',
	normalize: normalizeEmail,
});

/** What `table` encrypts: its declared columns, and the address where accounts encrypt it. */
function encryptedColumnsOf(
	declared: EncryptedColumns | undefined,
	accountEmail: boolean,
): EncryptedColumns {
	return { ...declared, ...(accountEmail ? { email: ACCOUNT_EMAIL_COLUMN } : {}) };
}

/** Ciphertext begins with the envelope tag. An address can too, but it holds an "@". */
function isSealedValue(value: string): boolean {
	return value.startsWith('enc:v2:') && !value.includes('@');
}

/** The columns an ORDER BY names, in any of its forms. */
function orderedColumns<T extends object>(orderBy: QueryOptions<T>['orderBy']): string[] {
	if (!orderBy) {
		return [];
	}

	if (Array.isArray(orderBy)) {
		return orderBy.map((order) => String(order.column));
	}

	return 'column' in orderBy && typeof orderBy.column === 'string'
		? [orderBy.column]
		: Object.keys(orderBy);
}

class TableCipher {
	readonly columns: ReadonlyMap<string, EncryptedColumn>;

	constructor(
		readonly table: string,
		readonly primaryKey: string,
		columns: EncryptedColumns,
		private readonly keyring: FieldEncryptionKeyring,
	) {
		this.columns = new Map(Object.entries(columns));
	}

	/** Binds a value to its column: ciphertext of one column does not decrypt in another. */
	purpose(column: string): string {
		return `${this.table}.${column}`;
	}

	/** The hash an equality filter on `column` matches. */
	lookup(column: string, value: string): string {
		const normalize = this.columns.get(column)?.normalize;

		return this.keyring.lookup(normalize ? normalize(value) : value, this.purpose(column));
	}

	/** The stored form of the values of a write. */
	seal<V extends object>(values: V): V {
		const sealed = { ...values };

		for (const [column, { lookup, normalize }] of this.columns) {
			if (lookup !== undefined && Reflect.get(sealed, lookup) !== undefined) {
				throw new TypeError(
					`${this.table}.${lookup} is computed from ${this.purpose(column)}: write ${column}.`,
				);
			}

			const value: unknown = Reflect.get(sealed, column);

			if (value === undefined) {
				continue;
			}

			if (value !== null && typeof value !== 'string') {
				throw new TypeError(`${this.purpose(column)} is encrypted: it takes a string or null.`);
			}

			const plain = value === null || !normalize ? value : normalize(value);

			const purpose = this.purpose(column);

			Reflect.set(sealed, column, plain === null ? null : this.keyring.encrypt(plain, purpose));

			if (lookup !== undefined) {
				Reflect.set(sealed, lookup, plain === null ? null : this.keyring.lookup(plain, purpose));
			}
		}

		return sealed;
	}

	/** The plaintext form of a row read from the table. Errors name the row, never the value. */
	open<V extends object>(row: V): V {
		const opened = { ...row };

		for (const column of this.columns.keys()) {
			const value: unknown = Reflect.get(opened, column);

			if (value === undefined || value === null) {
				continue;
			}

			const id: unknown = Reflect.get(opened, this.primaryKey);

			const where = `${this.purpose(column)}${id === undefined ? '' : ` of row ${String(id)}`}`;

			if (typeof value !== 'string' || !isSealedValue(value)) {
				throw new Error(`${where} is not encrypted. Run bun strata encryption:rotate.`);
			}

			try {
				Reflect.set(opened, column, this.keyring.decrypt(value, this.purpose(column)));
			} catch {
				throw new Error(
					`Cannot decrypt ${where}: KMS_ENCRYPTION_KEYRING does not hold its key, or the value was changed.`,
				);
			}
		}

		return opened;
	}

	/** The encrypted column a reference names, qualified by this table or not. */
	private column(reference: string): { name: string; prefix: string } | undefined {
		const dot = reference.indexOf('.');

		const prefix = reference.slice(0, dot + 1);

		if (prefix && prefix !== `${this.table}.`) {
			return undefined;
		}

		const name = reference.slice(dot + 1);

		return this.columns.has(name) ? { name, prefix } : undefined;
	}

	refuse(reference: string, use: string): void {
		const found = this.column(reference);

		if (found) {
			const { lookup } = this.columns.get(found.name) ?? {};

			throw new QueryInputError(
				`${this.purpose(found.name)} is encrypted, so no query can ${use} it.${
					lookup === undefined ? '' : ' Only equality filters work.'
				}`,
			);
		}
	}

	/** The predicate with every encrypted column replaced by its lookup, in the same order. */
	private filter<W extends object>(where: W): W {
		const rewritten = { ...where };

		for (const key of Object.keys(rewritten)) {
			Reflect.deleteProperty(rewritten, key);
		}

		for (const [reference, value] of Object.entries(where)) {
			const found = this.column(reference);

			if (!found) {
				Reflect.set(rewritten, reference, value);
				continue;
			}

			const { lookup } = this.columns.get(found.name) ?? {};

			const operator = queryOperands(value);

			const nullTest = operator
				? Object.keys(operator).every((key) => key === 'isNull')
				: value === null;

			if (nullTest) {
				Reflect.set(rewritten, reference, value);
				continue;
			}

			if (lookup === undefined) {
				throw new QueryInputError(
					`${this.purpose(found.name)} is encrypted and has no lookup column, so it cannot be filtered. Declare encrypted({ lookup }).`,
				);
			}

			const hash = (member: unknown) => {
				if (member === null) {
					return null;
				}

				if (typeof member !== 'string') {
					throw new QueryInputError(
						`A filter on ${this.purpose(found.name)} takes a string or null.`,
					);
				}

				return this.lookup(found.name, member);
			};

			const target = `${found.prefix}${lookup}`;

			if (!operator) {
				Reflect.set(rewritten, target, hash(value));
			} else if (
				Object.keys(operator).every((key) => key === 'eq' || key === 'in') &&
				(operator.in === undefined || Array.isArray(operator.in))
			) {
				const eq = operator.eq === undefined ? undefined : hash(operator.eq);

				const list = operator.in?.map(hash);

				Reflect.set(
					rewritten,
					target,
					list === undefined
						? op({ eq: eq ?? null })
						: op(eq === undefined ? { in: list } : { eq, in: list }),
				);
			} else {
				this.refuse(reference, 'compare');
			}
		}

		return rewritten;
	}

	private nodes<T extends object>(nodes: readonly WhereNode<T>[]): WhereNode<T>[] {
		return nodes.map((node) => {
			if ('group' in node) {
				return { ...node, group: this.nodes(node.group) };
			}

			if ('where' in node) {
				return { ...node, where: this.filter(node.where) };
			}

			const columns =
				'fullText' in node
					? node.fullText.columns
					: 'compareRow' in node
						? node.compareRow.columns
						: [];

			for (const column of columns) {
				this.refuse(column, 'compare or search');
			}

			return node;
		});
	}

	/** The predicates as the database can answer them. */
	filters<T extends object>(
		where: QueryWhere<T> | undefined,
		whereNodes: readonly WhereNode<T>[],
	): { where: QueryWhere<T> | undefined; whereNodes: WhereNode<T>[] } {
		return {
			where: where && this.filter(where),
			whereNodes: this.nodes(whereNodes),
		};
	}

	/** Refuses every other place where a statement would read a stored value. */
	check<T extends object>(options: QueryOptions<T>): void {
		const { orderBy, groupBy, having, select, joins } = options;

		for (const column of orderedColumns(orderBy)) {
			this.refuse(column, 'sort by');
		}

		for (const column of [groupBy ?? []].flat()) {
			this.refuse(column, 'group by');
		}

		for (const column of Object.keys(having ?? {})) {
			this.refuse(column, 'filter groups by');
		}

		for (const { on } of joins ?? []) {
			for (const { left, right } of on) {
				this.refuse(`${left.table}.${left.column}`, 'join on');
				this.refuse(`${right.table}.${right.column}`, 'join on');
			}
		}

		for (const item of select ?? []) {
			// A plain column keeps its name, so its value is opened with the row.
			if (
				(item.kind === 'column' && (item.as ?? item.column) !== item.column) ||
				item.kind === 'textColumn' ||
				item.kind === 'tsRank'
			) {
				this.refuse(`${item.table}.${item.column}`, 'select an expression of');
			}
		}
	}
}

/** The cipher of a table with encrypted columns, which needs the keyring. */
function tableCipher(
	table: string,
	primaryKey: string,
	columns: EncryptedColumns,
	keyring: FieldEncryptionKeyring | undefined,
): TableCipher {
	if (!keyring) {
		throw new TypeError(
			`${table}.${Object.keys(columns).join(', ')} is encrypted: set KMS_ENCRYPTION_KEYRING.`,
		);
	}

	return new TableCipher(table, primaryKey, columns, keyring);
}

export type { EncryptedColumn, EncryptedColumns };
export { encryptedColumnsOf, isSealedValue, orderedColumns, TableCipher, tableCipher };
