import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings.ts';
import type { DatabaseDefinition, SqlStatement } from '/home/user/strata/src/core/database/driverPorts.ts';
import type { DatabaseSession } from '/home/user/strata/src/core/database/session.ts';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens.ts';
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { resourceService, type ServiceDeclaration } from '/home/user/strata/src/core/contracts/services.ts';

export async function app(definition: DatabaseDefinition, observe?: (s: SqlStatement) => void, extra: ServiceDeclaration[] = []) {
	let services: ServiceDeclaration[] = [...createDatabaseBindings(definition)];
	if (observe) {
		services = services.map((item) => {
			if (item.kind !== 'resource') return item;
			return resourceService(item.token as any, {
				lifetime: 'application',
				dependencies: item.dependencies,
				create: (...deps: any[]) => {
					const d = (item as any).create(...deps);
					return {
						...d,
						open: async (signal: AbortSignal) => {
							const o = await d.open(signal);
							if (!o.ok) return o;
							const raw = o.value;
							const tx = (r: any): any => ({
								execute: (s: SqlStatement) => { observe(s); return r.execute(s); },
								savepoint: (w: any) => r.savepoint((c: any) => w(tx(c))),
							});
							return { ok: true, value: {
								dialect: raw.dialect, capabilities: raw.capabilities,
								execute: (s: SqlStatement) => { observe(s); return raw.execute(s); },
								checkout: async (opt: any) => { const a = await raw.checkout(opt); return a.ok ? { ok: true, value: { begin: (w: any) => a.value.begin((c: any) => w(tx(c))), release: () => a.value.release(), discard: () => a.value.discard() } } : a; },
								close: () => raw.close(),
							} };
						},
					};
				},
			});
		});
	}
	const application = createApplication({ providers: [], services: [...services, ...extra] });
	await application.start();
	const run = <T>(work: (db: DatabaseSession) => T | Promise<T>) =>
		application.run((scope) => work(scope.resolve(DATABASE_SESSION_TOKEN)));
	return { run, close: () => application.stop() };
}
