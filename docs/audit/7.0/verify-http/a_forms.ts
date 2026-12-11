import { parseFormBody as bootstrapParseFormBody } from '/home/user/strata/src/bootstrap/web/forms';
import { parseFormBody as coreParseFormBody } from '/home/user/strata/src/core/http/parseFormBody';
import { errorResponse } from '/home/user/strata/src/core/http/response';
const mk = () => new Request('http://x/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=100%&ok=1' });
for (const [label, fn] of [['@getstrata/bootstrap parseFormBody', bootstrapParseFormBody], ['@getstrata/core parseFormBody', coreParseFormBody]] as const) {
  try { console.log(`${label}: ${JSON.stringify(await (fn as (r: Request) => Promise<unknown>)(mk()))}`); }
  catch (e) { const r = errorResponse(e); console.log(`${label}: throws ${(e as Error).name} -> HTTP ${r.status} ${await r.text()}`); }
}
const json = new Request('http://x/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
console.log('bootstrap parseFormBody on JSON body:', JSON.stringify(await bootstrapParseFormBody(json)));
