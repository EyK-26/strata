/**
 * The token abilities of a resource, one per action: `<resource>:list`, `:view`, `:create`,
 * `:update` and `:delete`. An API `resource()` requires them of bearer tokens; a module lists
 * them under `abilities` to say which roles may be issued such tokens.
 */
function resourceAbilities(resource: string) {
	return [
		`${resource}:list`,
		`${resource}:view`,
		`${resource}:create`,
		`${resource}:update`,
		`${resource}:delete`,
	] as const;
}

export { resourceAbilities };
