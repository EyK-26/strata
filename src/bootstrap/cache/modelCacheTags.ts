import type { AppModule } from '../contracts';

function cacheTagsForModelWrite(
	tableName: string,
	action: string,
	modules: readonly AppModule[],
): string[] {
	const module = modules.find((entry) => entry.tableName === tableName);

	const baseTags = module?.cacheTags ?? [tableName.endsWith('s') ? tableName : `${tableName}s`];

	const extras =
		action === 'deleted' || action === 'force-deleted' ? (module?.cacheDeleteExtraTags ?? []) : [];

	return [...new Set([...baseTags, ...extras])];
}

export { cacheTagsForModelWrite };
