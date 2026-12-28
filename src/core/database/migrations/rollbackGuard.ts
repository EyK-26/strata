import { assertSafeIdentifier } from '../../workspace/workspaceRlsPolicy.ts';

/** A table whose rows stop a rollback: every row, or those `holding` selects. */
type GuardedTable = string | Readonly<{ name: string; holding: string }>;

/**
 * One statement that runs `statements` only while none of `tables` holds a row that stops it, and
 * raises `message` otherwise. The tables stay locked and are read with row security off, so rows a
 * policy would hide still count and a role that row security applies to fails instead.
 */
function whileTablesEmptySql(options: {
	tables: readonly GuardedTable[];
	message: string;
	statements: readonly string[];
}): string {
	const tables = options.tables.map((table) => {
		const { name, holding } = typeof table === 'string' ? { name: table, holding: '' } : table;

		return { name: `"${assertSafeIdentifier(name)}"`, where: holding && ` WHERE ${holding}` };
	});

	return `DO $rollback$
DECLARE
  previous text := current_setting('row_security');
BEGIN
  PERFORM set_config('row_security', 'off', true);
  LOCK TABLE ${tables.map(({ name }) => name).join(', ')} IN ACCESS EXCLUSIVE MODE;
  IF ${tables.map(({ name, where }) => `EXISTS (SELECT 1 FROM ${name}${where})`).join(' OR ')} THEN
    RAISE EXCEPTION '${options.message.replaceAll("'", "''").replaceAll('%', '%%')}';
  END IF;
  ${options.statements.join(';\n  ')};
  PERFORM set_config('row_security', previous, true);
END
$rollback$`;
}

export { whileTablesEmptySql };
