import { countSingleCasts } from '/tmp/claude-0/s/584444167283/scratchpad/audit/verify-tooling-queue/wt/scripts/check-type-casts.ts';
const by: Record<string, number> = {};
let total = 0;
for await (const p of new Bun.Glob('src/**/*.ts').scan('.')) {
	const n = countSingleCasts(await Bun.file(p).text(), p);
	if (!n) continue;
	total += n;
	const dir = p.split('/').slice(0, 3).join('/');
	by[dir] = (by[dir] ?? 0) + n;
}
console.log(total, Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 5));
