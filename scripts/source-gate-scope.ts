const PUBLISHED_SOURCE_SCOPES = [
	{ id: 'cli', label: 'CLI', root: 'packages/strata-framework/cli' },
	{ id: 'starter', label: 'Starter', root: 'packages/create-strata' },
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

	// Build output and the generator's templates are not the package's runtime source.
	return !/^(?:dist|templates|node_modules)\//.test(relative);
}

function publishedSourceFiles(scope: PublishedSourceScope, cwd: string): string[] {
	const files = new Bun.Glob(`${scope.root}/**/*`).scanSync({ cwd, dot: true });

	return [...files]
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
