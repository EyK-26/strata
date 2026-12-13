const PUBLISHED_SOURCE_SCOPES = [
	{ id: 'cli', label: 'CLI', root: 'packages/strata-cli' },
	{ id: 'starter', label: 'Starter', root: 'packages/strata-starter' },
] as const;

type PublishedSourceScope = (typeof PUBLISHED_SOURCE_SCOPES)[number];

type PublishedSourceId = PublishedSourceScope['id'];

const SOURCE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const DECLARATION_EXTENSION = /\.d\.[cm]?ts$/;

const TYPESCRIPT_EXTENSION = /\.(?:[cm]?ts|tsx)$/;

function normalizeSourcePath(path: string, root: string): string {
	const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');

	const prefix = `${root.replaceAll('\\', '/').replace(/\/+$/, '')}/`;

	return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

function isPublishedSource(file: string, scope: PublishedSourceScope): boolean {
	if (
		!file.startsWith(`${scope.root}/`) ||
		!SOURCE_EXTENSION.test(file) ||
		DECLARATION_EXTENSION.test(file)
	) {
		return false;
	}

	const relative = file.slice(scope.root.length + 1);

	// Measure the published executable entry and its source graph in the workspace.
	// Starter's dist output is a bundle of the same files.
	return !relative.includes('/') || relative.startsWith('src/');
}

function publishedSourceFiles(scope: PublishedSourceScope, cwd: string): string[] {
	const entryFiles = new Bun.Glob(`${scope.root}/*`).scanSync({ cwd, dot: true });

	const moduleFiles = new Bun.Glob(`${scope.root}/src/**/*`).scanSync({ cwd, dot: true });

	return [...entryFiles, ...moduleFiles]
		.map((file) => normalizeSourcePath(file, cwd))
		.filter((file) => isPublishedSource(file, scope))
		.sort();
}

function isTypeScriptSource(file: string): boolean {
	return TYPESCRIPT_EXTENSION.test(file);
}

export type { PublishedSourceId, PublishedSourceScope };
export {
	isPublishedSource,
	isTypeScriptSource,
	normalizeSourcePath,
	PUBLISHED_SOURCE_SCOPES,
	publishedSourceFiles,
};
