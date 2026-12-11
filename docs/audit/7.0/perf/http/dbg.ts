import { createServiceToken, isServiceToken } from '@getstrata/core/contracts/token';
import { ServiceContainer } from '@getstrata/core/contracts/container';
const t = createServiceToken('x');
console.log(isServiceToken(t), Object.isFrozen(t));
const c = new ServiceContainer();
c.set(t, 1); console.log('ok container');
const def = Object.freeze({ token: t });
const copy = Object.freeze({ ...def });
console.log(isServiceToken(copy.token));
