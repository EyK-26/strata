type Decision<Scope> = (scope: Scope) => boolean | Promise<boolean>;

/** Explicit scope and request-local memoization. Feature flags never grant permissions. */
export function defineFeatures<Scope>() {
	return <Name extends string>(definitions: Readonly<Record<Name, Decision<Scope>>>) => {
		const rules = Object.freeze({ ...definitions });

		return Object.freeze({
			for(scope: Scope) {
				const decisions = new Map<Name, Promise<boolean>>();

				function active(name: Name): Promise<boolean> {
					if (!Object.hasOwn(rules, name)) {
						return Promise.resolve(false);
					}

					const cached = decisions.get(name);

					if (cached) {
						return cached;
					}

					const decision = Promise.resolve()
						.then(() => rules[name](scope))
						.then((value) => value === true);

					decisions.set(name, decision);

					return decision;
				}

				return Object.freeze({
					active,
					async all(...names: Name[]) {
						return (await Promise.all(names.map(active))).every(Boolean);
					},
				});
			},
		});
	};
}
