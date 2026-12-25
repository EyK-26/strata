import type { RuntimeSettings } from '../../src/bootstrap/config';

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** The settings of a kernel built by hand; change what the test is about before binding them. */
export function runtimeSettings(): Writable<RuntimeSettings> {
	return { redisUrl: '', debug: false, appUrl: 'http://localhost:3000', apiPrefix: '/api/v1' };
}
