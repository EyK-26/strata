import assert from 'node:assert/strict';

function property(value: unknown, key: string): unknown {
	if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) {
		throw new Error(`Missing response key "${key}".`);
	}

	return Reflect.get(value, key);
}

/** Consume the body exactly once. Native clients and streaming tests keep their normal Response API. */
export async function assertResponse(input: Response | Promise<Response>) {
	const response = await input;

	const body = await response.text();

	let decoded: unknown;

	const json = () => {
		if (decoded === undefined) {
			decoded = JSON.parse(body);
		}

		return decoded;
	};

	const api = {
		assertStatus(status: number) {
			assert.equal(response.status, status);

			return api;
		},
		assertOk: () => api.assertStatus(200),
		assertCreated: () => api.assertStatus(201),
		assertForbidden: () => api.assertStatus(403),
		assertNotFound: () => api.assertStatus(404),
		assertJson(expected: unknown) {
			assert.deepStrictEqual(json(), expected);

			return api;
		},
		assertJsonPath(path: string, expected: unknown) {
			assert.deepStrictEqual(path.split('.').reduce<unknown>(property, json()), expected);

			return api;
		},
		assertValidationErrors(...fields: string[]) {
			api.assertStatus(422);
			const errors = property(json(), 'details');

			for (const name of fields) {
				const messages = property(errors, name);

				assert.ok(
					Array.isArray(messages) && messages.length > 0,
					`Expected validation errors for ${name}.`,
				);
			}

			return api;
		},
		assertRedirect(location: string) {
			assert.ok([301, 302, 303, 307, 308].includes(response.status));
			assert.equal(response.headers.get('location'), location);

			return api;
		},
	};

	return api;
}

type Lookup = { exists(): Promise<boolean> };

type Count = { count(): Promise<number> };

/** Supply a filtered model or table query from the intended workspace. */
export async function assertDatabaseHas(query: Lookup) {
	assert.equal(await query.exists(), true);
}

export async function assertDatabaseMissing(query: Lookup) {
	assert.equal(await query.exists(), false);
}

export async function assertDatabaseCount(query: Count, count: number) {
	assert.equal(await query.count(), count);
}

export function assertDatabaseEmpty(query: Count) {
	return assertDatabaseCount(query, 0);
}

export function assertSoftDeleted(query: { onlyTrashed(): Lookup }) {
	return assertDatabaseHas(query.onlyTrashed());
}

export async function assertModelExists<T>(
	model: { find(key: T): Promise<unknown> },
	key: NoInfer<T>,
) {
	assert.ok(await model.find(key));
}

export async function assertModelMissing<T>(
	model: { find(key: T): Promise<unknown> },
	key: NoInfer<T>,
) {
	assert.equal(await model.find(key), null);
}
