/**
 * A fresh process: importing the application runtime and constructing an application acquire
 * no listener, timer, worker or signal handler.
 */
import assert from 'node:assert/strict';

const signals = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];

const before = signals();

let effects = 0;

const refuse = () => {
	effects++;
	throw new Error('Acquired during import or construction');
};

const { serve } = Bun;

const { setInterval, Worker } = globalThis;

const { on, once } = process;

Bun.serve = refuse as never;
globalThis.setInterval = refuse as never;
globalThis.Worker = refuse as never;

for (const method of ['on', 'once'] as const) {
	const original = process[method];

	process[method] = function (this: typeof process, event: string, ...args: unknown[]) {
		if (event === 'SIGINT' || event === 'SIGTERM') {
			refuse();
		}

		return Reflect.apply(original, this, [event, ...args]);
	} as never;
}

const { createApplication } = await import('#core/runtime/application');

let setups = 0;

const application = createApplication({
	providers: [
		{
			name: 'unstarted',
			setup() {
				setups++;
			},
		},
	],
});

assert.equal(effects, 0);
assert.equal(setups, 0);
assert.equal(application.state.cleanup, 'not-required');
assert.deepEqual(signals(), before);

Object.assign(Bun, { serve });
Object.assign(globalThis, { setInterval, Worker });
Object.assign(process, { on, once });

await application.stop();
await assert.rejects(application.start());
