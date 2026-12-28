import { parseRecordId } from '#core/http/securedRouteModelBinding';

/** A record finder for a numeric segment, over a lookup by id. */
export function byId<Rest extends unknown[], Model>(
	lookup: (id: number, ...rest: Rest) => Model | Promise<Model>,
) {
	return async (key: string, ...rest: Rest) => {
		const id = parseRecordId(key);

		return id === null ? null : { record: await lookup(id, ...rest) };
	};
}

/** A record finder for a string segment, over a lookup by key. */
export function byKey<Rest extends unknown[], Model>(
	lookup: (key: string, ...rest: Rest) => Model | Promise<Model>,
) {
	return async (key: string, ...rest: Rest) => ({ record: await lookup(key, ...rest) });
}
