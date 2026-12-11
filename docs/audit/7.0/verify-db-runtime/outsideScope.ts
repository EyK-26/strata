import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'pg', connections: { pg: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime', max: 1 } } }) });
await app.start();
const r = await app.run({ kind: 'command' }, (s) => { const db = s.resolve(DATABASE_SESSION_TOKEN); return db.transaction(async () => db.execute({ text: 'SELECT 1', params: [] }).then(() => 'ran', (e: any) => e.code)); });
console.log('root session used inside its own transaction (max 1):', r);
await app.stop();
