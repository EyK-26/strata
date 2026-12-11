// HTTP-05 full scale: route compilation and the extra composeRouteMaps passes (GET+POST per path).
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { compileRoutePlan } from '/home/user/strata/src/bootstrap/routeCompiler';
import { composeRouteMaps } from '/home/user/strata/src/bootstrap/routePlan';

const fmt = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s[1]!; return `${m.toFixed(0)} [${s[0]!.toFixed(0)}..${s[2]!.toFixed(0)}]${(s[2]! - s[0]!) / m > 0.2 ? ' NOISY' : ''}`; };
test('route scale', async () => {
	for (const n of (process.env.VP_PATHS ?? '1000,2000,4000,8000').split(',').map(Number)) {
		const c: number[] = [], b: number[] = [], k: number[] = [];
		for (let rep = 0; rep < 3; rep++) {
			const raw: Record<string, unknown> = {};
			for (let i = 0; i < n; i++) raw[`/m${i % 50}/r${i}/:id`] = { GET: () => new Response('x'), POST: () => new Response('y') };
			let t = performance.now(); compileRoutePlan([{ name: 'a', routes: raw }]); c.push(performance.now() - t);
			const deps = createMockDependencies(new ServiceContainer());
			t = performance.now();
			const built = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }: any) => { const out: Record<string, unknown> = {}; for (let i = 0; i < n; i++) out[`/m${i % 50}/r${i}/:id`] = { GET: kernel.wrapApi(async () => new Response('x')), POST: kernel.wrapApi(async () => new Response('y')) }; return out; } }] } as never);
			b.push(performance.now() - t);
			t = performance.now(); composeRouteMaps(composeRouteMaps(built), {}); k.push(performance.now() - t);
		}
		console.log(`${n} paths (${2 * n} ops): compileRoutePlan=${fmt(c)}ms buildModuleRoutes+wrapApi=${fmt(b)}ms two extra composeRouteMaps=${fmt(k)}ms`);
	}
}, 900_000);
