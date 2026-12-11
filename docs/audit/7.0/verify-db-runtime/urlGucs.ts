const sql = new Bun.SQL({ url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime?lock_timeout=2000&idle_in_transaction_session_timeout=7000', max: 1 });
console.log(await sql.unsafe("SELECT current_setting('lock_timeout') lt, current_setting('idle_in_transaction_session_timeout') iit"));
await sql.close();
