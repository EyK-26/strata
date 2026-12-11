import { discoverModels } from '/home/user/strata/src/bootstrap/discoverModels.ts';
import { discoverListeners } from '/home/user/strata/src/bootstrap/discoverListeners.ts';
const root = new URL('./fakeapp/src/', import.meta.url).pathname;
console.log('models found:', (await discoverModels(`${root}models`)).length);
console.log('listeners in missing dir:', (await discoverListeners({ directory: `${root}nope` })).length);
console.log('models in missing dir:', await discoverModels(`${root}nope`).then((m) => m.length, (e) => `throws ${e.code}`));
