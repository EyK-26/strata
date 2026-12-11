// What a browser actually sends for a field typed as "100%": URLSearchParams encoding (same as HTML forms).
import { parseFormBody as bootstrapParseFormBody } from '/home/user/strata/src/bootstrap/web/forms';
const body = new URLSearchParams({ password: '100%', note: 'a+b c' }).toString();
console.log('browser-style body:', body);
const r = new Request('http://x/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
console.log('bootstrap parseFormBody:', JSON.stringify(await bootstrapParseFormBody(r)));
const crafted = new Request('http://x/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a%ZZ' });
try { await bootstrapParseFormBody(crafted); } catch (e) { console.log('crafted body "email=a%ZZ":', (e as Error).name); }
