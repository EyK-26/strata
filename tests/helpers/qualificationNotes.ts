import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { enableTenantRlsSql } from '../../src/core/tenant/enableTenantRls.ts';

/** Business data belongs to qualification fixtures, never the generated starter. */
export async function installQualificationNotes(
	app: string,
	tenancy: 'none' | 'rls',
	options: { seed?: boolean; webhook?: boolean } = {},
): Promise<string> {
	const tenant = tenancy !== 'none';

	await mkdir(join(app, 'src/models'), { recursive: true });
	await writeFile(
		join(app, 'src/models/Note.ts'),
		`import {defineModel,field,type ModelAttributes} from '@getstrata/core/database/model';
export class Note extends defineModel({table:'notes',fields:{id:field.number(),body:field.string(),${tenant ? 'tenant_id:field.number(),' : ''}created_at:field.timestamp()},defaultOrderBy:{column:'id',direction:'ASC'}}){static $fillable=['body'${tenant ? ",'tenant_id'" : ''}] as const;static $timestamps=false;}
export type NoteRecord=ModelAttributes<Note>;
`,
	);
	const register = join(app, 'src/models/register.ts');

	const source = await readFile(register, 'utf8');

	await writeFile(
		register,
		`import {Note} from './Note.ts';\n${source.replace('Object.freeze([', 'Object.freeze([Note,')}`,
	);
	const statements = [
		`CREATE TABLE notes (id SERIAL PRIMARY KEY, body TEXT NOT NULL, ${tenant ? 'tenant_id INTEGER NOT NULL DEFAULT 1,' : ''} created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
	];

	if (options.seed) {
		statements.push(
			`INSERT INTO notes(body${tenant ? ',tenant_id' : ''}) VALUES ('Welcome to Strata!'${tenant ? ',1' : ''})`,
		);
	}

	if (tenancy === 'rls') {
		statements.push(enableTenantRlsSql('notes'));
	}

	const migration = join(app, 'src/db/migrations/0002_qualification_notes.ts');

	await writeFile(
		migration,
		`import type {Migration} from '@getstrata/core/database/migrations/types';
export default {name:'0002_qualification_notes',async up(db){${statements.map((sql) => `await db.unsafe(${JSON.stringify(sql)});`).join('\n')}},async down(db){await db.unsafe('DROP TABLE IF EXISTS notes');}} satisfies Migration;\n`,
	);

	if (options.webhook) {
		await mkdir(join(app, 'src/listeners'), { recursive: true });
		await writeFile(
			join(app, 'src/listeners/qualificationNoteCreated.ts'),
			`import type {ListenerDeclarations} from '@getstrata/bootstrap/discoverListeners';
import {service} from '@getstrata/core/contracts/services';
import {createServiceToken} from '@getstrata/core/contracts/token';
import {modelEffects,type AfterCommitModelListener} from '@getstrata/core/database/definitions';
import {APPLICATION_WEBHOOKS} from '@getstrata/bootstrap/application';
import {CORE_QUEUE_TOKEN} from '@getstrata/core/contracts/serviceTokens';
import {Note,type NoteRecord} from '../models/Note.ts';
const created=createServiceToken<AfterCommitModelListener<NoteRecord>>('qualification.notes.created');
export default {services:[service(created,{lifetime:'application',dependencies:[CORE_QUEUE_TOKEN,APPLICATION_WEBHOOKS],create:(queue,webhooks)=>async(data,{database})=>{await webhooks.dispatch(database,queue,'notes.created',data);}})],modelEffects:[modelEffects(Note,[{action:'created',afterCommit:created}])]} satisfies ListenerDeclarations;
`,
		);
		// A native sink fault: delivery rows for the "recording" event fail after the delivery.
		await writeFile(
			join(app, 'src/db/migrations/9000_qualification_webhook_fault.ts'),
			`import type {Migration} from '@getstrata/core/database/migrations/types';
export default {name:'9000_qualification_webhook_fault',async up(db){await db.unsafe(${JSON.stringify(
				"CREATE FUNCTION qualification_recording_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event = 'recording' THEN RAISE EXCEPTION 'qualification recording fault'; END IF; RETURN NEW; END $$",
			)});await db.unsafe(${JSON.stringify(
				'CREATE TRIGGER qualification_recording_fault BEFORE INSERT ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION qualification_recording_fault()',
			)});},async down(db){await db.unsafe('DROP TRIGGER IF EXISTS qualification_recording_fault ON webhook_deliveries');await db.unsafe('DROP FUNCTION IF EXISTS qualification_recording_fault()');}} satisfies Migration;\n`,
		);
		// The route-composition example from the generated README, as an installed module.
		await mkdir(join(app, 'src/modules/qualificationWebhooks'), { recursive: true });
		await writeFile(
			join(app, 'src/modules/qualificationWebhooks/index.ts'),
			`import type { AppModule } from "@getstrata/bootstrap/contracts";
import { APPLICATION_WEBHOOKS } from "@getstrata/bootstrap/application";
import { defineRoutes, post, type Context, type ModuleServices } from "@getstrata/bootstrap/routes";

class OrderController {
  constructor(private readonly services: ModuleServices) {}

  async store({ request, database }: Context) {
    const order = (await request.json()) as { id: number };
    await this.services.resolve(APPLICATION_WEBHOOKS).dispatch(database, this.services.queue, "orders.paid", order);
    return Response.json(order, { status: 201 });
  }
}

export default {
  name: "qualification.webhook-route",
  routes: defineRoutes({
    store: post("/qualification/orders", [OrderController, "store"], { csrf: "exempt" }),
  }),
} satisfies AppModule;
`,
		);
	}

	return migration;
}

export function qualificationNotesModule(tenant: boolean): string {
	return `import type {AppModule} from '@getstrata/bootstrap/contracts';
import {defineRoutes,get,type Context} from '@getstrata/bootstrap/routes';
import {Note} from '../../models/Note.ts';
export default {name:'notes',routes:defineRoutes({list:get('/notes',async({database${tenant ? ',tenant' : ''}}:Context)=>{const rows=await database.model(Note).query()${tenant ? '.where({tenant_id:tenant.id})' : ''}.orderBy({column:'id',direction:'DESC'}).limit(100).get();return {data:rows.map(row=>row.toObject())};},{auth:'required'})})} satisfies AppModule;`;
}
