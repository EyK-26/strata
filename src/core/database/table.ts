import { snapshotTable } from './definitionSnapshot';
import type { EncryptedColumns, TableCipher } from './encryptedColumns';
import type { QueryOrder } from './types.ts';

interface TableDefinition<
	TEntity,
	PrimaryKey extends keyof TEntity & string = keyof TEntity & string,
> {
	name: string;
	primaryKey: PrimaryKey;
	columns: readonly (keyof TEntity & string)[];
	defaultOrderBy?: QueryOrder<TEntity> | QueryOrder<TEntity>[];
	softDeletes?: boolean | { column?: keyof TEntity & string };
	/** Columns that hold no NULL; a seeking read compares them without a NULL branch. */
	notNull?: readonly (keyof TEntity & string)[];
	/**
	 * Columns stored as ciphertext. A binding of the application reads and writes them as
	 * plaintext with `KMS_ENCRYPTION_KEYRING`.
	 */
	encrypted?: EncryptedColumns;
	/** Set by the application's model registry; `null` reads and writes the stored form. */
	cipher?: TableCipher | null;
}

function defineTable<TEntity, PrimaryKey extends keyof TEntity & string = keyof TEntity & string>(
	definition: TableDefinition<TEntity, PrimaryKey>,
): TableDefinition<TEntity, PrimaryKey> {
	return snapshotTable(definition);
}

export type { TableDefinition };
export { defineTable };
