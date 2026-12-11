import { errorResponse } from '/home/user/strata/src/core/http/response';
const fetchFailure = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:443'), { code: 'ECONNREFUSED' });
const fsFailure = Object.assign(new Error("ENOENT: no such file or directory, open 'storage/x'"), { code: 'ENOENT', errno: -2 });
for (const e of [fetchFailure, fsFailure]) { const r = errorResponse(e); console.log(`${(e as { code: string }).code} -> ${r.status} ${await r.text()}`); }
