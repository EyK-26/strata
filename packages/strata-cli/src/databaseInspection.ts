/**
 * The one reader of the database catalog: `db:show`, `db:table`, `make:model --from-table` and
 * the `model:*` commands. Runtime connections only. It never reads application rows or returns
 * SQL defaults, expressions or grants.
 */
import type { CommandBootstrappedApp } from '@getstrata/bootstrap/application';

interface ColumnDescription {
	readonly name: string;
	/** As PostgreSQL prints it, with modifiers: `character varying(255)`. */
	readonly type: string;
	readonly nullable: boolean;
	/** The type without modifiers; a domain's underlying type. */
	readonly base: string;
	readonly enumerated: boolean;
	/** An enumerated type's labels, in their declared order. */
	readonly labels?: readonly string[] | null;
	/** It has a default or an identity; the expression itself is never read. */
	readonly hasDefault?: boolean;
	/** PostgreSQL computes it: no write may set it. */
	readonly generated?: boolean;
	/** A unique index covers it. */
	readonly unique?: boolean;
	/** The table a foreign key on it points to, the tenant column aside. */
	readonly references?: string;
}

interface TableDescription {
	readonly name: string;
	readonly rls: boolean;
	readonly forced_rls: boolean;
	/** A view or materialized view: PostgreSQL records no nullability for its columns. */
	readonly view?: boolean;
	/** The runtime role may select from it. */
	readonly readable: boolean;
	readonly columns: ColumnDescription[] | null;
	readonly primary_key: string[] | null;
	readonly indexes: string[] | null;
	readonly constraints: string[] | null;
}

/** The catalog query behind `describeTables`. */
function tableDescriptionQuery(tables?: readonly string[]): { text: string; params: unknown[] } {
	return {
		text: `SELECT c.relname AS name, c.relrowsecurity AS rls,
c.relforcerowsecurity AS forced_rls, c.relkind IN ('v','m') AS view,
(has_schema_privilege('public','USAGE') AND has_table_privilege(c.oid,'SELECT')) AS readable,
CASE WHEN $1::text[] IS NOT NULL THEN (
 SELECT json_agg(json_build_object('name',a.attname,'type',pg_catalog.format_type(a.atttypid,a.atttypmod),
  'nullable',NOT (a.attnotnull OR t.typnotnull),'base',pg_catalog.format_type(b.oid,NULL),
  'enumerated',b.typtype='e',
  'labels',(SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid=b.oid),
  'hasDefault',(a.atthasdef AND a.attgenerated='') OR a.attidentity<>'',
  'generated',a.attgenerated<>'',
  'unique',EXISTS(SELECT 1 FROM pg_catalog.pg_index u WHERE u.indrelid=c.oid AND u.indisunique AND NOT u.indisprimary AND a.attnum=ANY(u.indkey)),
  'references',(SELECT f.relname FROM pg_catalog.pg_constraint fk JOIN pg_catalog.pg_class f ON f.oid=fk.confrelid
   WHERE fk.conrelid=c.oid AND fk.contype='f' AND a.attnum=ANY(fk.conkey) AND a.attname<>'tenant_id' LIMIT 1)
  ) ORDER BY a.attnum)
 FROM pg_catalog.pg_attribute a
 JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
 JOIN pg_catalog.pg_type b ON b.oid=COALESCE(NULLIF(t.typbasetype,0),t.oid)
 WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
) END AS columns,
CASE WHEN $1::text[] IS NOT NULL THEN (
 SELECT json_agg(a.attname ORDER BY k.position) FROM pg_catalog.pg_index i
 CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum,position)
 JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
 WHERE i.indrelid=c.oid AND i.indisprimary
) END AS primary_key,
CASE WHEN $1::text[] IS NOT NULL THEN ARRAY(
 SELECT i.indexname FROM pg_catalog.pg_indexes i WHERE i.schemaname='public' AND i.tablename=c.relname ORDER BY i.indexname
) END AS indexes,
CASE WHEN $1::text[] IS NOT NULL THEN ARRAY(
 SELECT con.conname FROM pg_catalog.pg_constraint con WHERE con.conrelid=c.oid ORDER BY con.conname
) END AS constraints
FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace
AND c.relkind IN ('r','p','v','m','f')
AND CASE WHEN $1::text[] IS NULL THEN c.relkind IN ('r','p') ELSE c.relname=ANY($1::text[]) END
ORDER BY c.relname`,
		params: [tables ?? null],
	};
}

/**
 * The public relations named in `tables`, views and foreign tables included, or every table
 * without its columns.
 */
async function describeTables(
	app: CommandBootstrappedApp,
	tables?: readonly string[],
): Promise<readonly TableDescription[]> {
	return app.invoke({ kind: 'command' }, ({ database }) =>
		database.execute<TableDescription>(tableDescriptionQuery(tables)),
	);
}

export type { ColumnDescription, TableDescription };
export { describeTables, tableDescriptionQuery };
