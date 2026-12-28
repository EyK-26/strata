import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Business data belongs to qualification fixtures, never the generated starter. */
export async function installQualificationNotes(
	app: string,
	tenancy: 'none' | 'rls',
): Promise<string> {
	const tenant = tenancy !== 'none';

	await mkdir(join(app, 'src/models'), { recursive: true });
	await writeFile(
		join(app, 'src/models/Note.ts'),
		`import {defineModel,field,type ModelAttributes} from '@getstrata/framework/model';
export class Note extends defineModel({table:'notes',fields:{id:field.number(),body:field.string(),${tenant ? 'tenant_id:field.number(),' : ''}created_at:field.timestamp()},defaultOrderBy:{column:'id',direction:'ASC'}}){static $fillable=['body'${tenant ? ",'tenant_id'" : ''}] as const;static $timestamps=false;}
export type NoteRecord=ModelAttributes<Note>;
`,
	);
	const migration = join(app, 'src/db/migrations/0002_qualification_notes.ts');

	await writeFile(
		migration,
		`import {defineMigration} from '@getstrata/framework/database';
export default defineMigration({name:'0002_qualification_notes',up(schema){
 schema.${tenant ? 'createTenantTable' : 'create'}('notes',table=>{table.id();table.text('body');table.timestamp('created_at').defaultRaw('NOW()');});
},down(schema){schema.drop('notes');}});\n`,
	);

	return migration;
}

export function qualificationNotesModule(tenant: boolean): string {
	return `import type {AppModule} from '@getstrata/framework/application';
import {defineRoutes,get,type Context} from '@getstrata/framework/routes';
import {Note} from '../../models/Note.ts';
export default {name:'notes',routes:defineRoutes({list:get('/notes',async({database${tenant ? ',tenant' : ''}}:Context)=>{const rows=await database.model(Note).query()${tenant ? '.where({tenant_id:tenant.id})' : ''}.orderBy({column:'id',direction:'DESC'}).limit(100).get();return {data:rows.map(row=>row.toObject())};},{auth:'required'})})} satisfies AppModule;`;
}
