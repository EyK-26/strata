import type { StrataAppConfig } from '../types.ts';

async function run(app: StrataAppConfig): Promise<void> {
	const { writePageBuild } = await import('#bootstrap/react/build');

	const { files } = await writePageBuild(app.root);

	console.log(`Wrote ${files.size} files to dist/pages.`);
}

export { run };
