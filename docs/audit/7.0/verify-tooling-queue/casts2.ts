import { countSingleCasts, countDoubleCasts } from '/tmp/claude-0/s/584444167283/scratchpad/audit/verify-tooling-queue/wt/scripts/check-type-casts.ts';
for (const dir of ['packages/strata-cli/src', 'packages/strata-starter/src']) {
	let s = 0, d = 0;
	for await (const p of new Bun.Glob(`${dir}/**/*.ts`).scan('.')) { const t = await Bun.file(p).text(); s += countSingleCasts(t, p); d += countDoubleCasts(t); }
	console.log(dir, 'single', s, 'double', d);
}
