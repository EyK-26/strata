import { hashPassword, verifyPassword } from '/home/user/strata/src/core/auth/password';
const a = 'a'.repeat(72) + 'SECRET-ONE';
const b = 'a'.repeat(72) + 'different';
const h = await hashPassword(a);
console.log('hash prefix', h.slice(0, 7));
console.log('verify same', await verifyPassword(a, h));
console.log('verify differing after 72 bytes', await verifyPassword(b, h));
const t0 = performance.now(); await verifyPassword('x', h); console.log('verify ms', (performance.now()-t0).toFixed(0));
