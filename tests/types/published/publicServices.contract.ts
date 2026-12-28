/** Checked against source and packed packages; never executed. */
import { defineJob } from '@getstrata/framework/queue';
import {
	createServiceToken,
	type QUEUE_TOKEN,
	service,
	type ServiceToken,
	valueService,
} from '@getstrata/framework/services';

export function serviceContracts(): void {
	const count = createServiceToken<number>('app.count');

	const name = createServiceToken<string>('app.name');

	valueService(count, 1);
	service(count, { create: () => 2 });
	// @ts-expect-error A typed token cannot declare a different service.
	valueService(count, 'wrong');
	// @ts-expect-error Factory results are checked against the token, not widened into a union.
	service(count, { create: () => 'wrong' });
	// @ts-expect-error Typed tokens are invariant even when the service is a subtype.
	const widened: ServiceToken<string | number> = name;

	void widened;

	const Notify = defineJob({
		name: 'notify',
		handle(payload: { address: string }, _context, services) {
			const resolved: number = services.resolve(count);

			// @ts-expect-error An explicit generic cannot bypass the typed key.
			services.resolve<string>(count);
			// @ts-expect-error Services are resolved by token, not by string.
			services.resolve('app.count');
			void [payload.address, resolved];
		},
	});

	void Notify;
}

export function dispatchContracts(
	queue: typeof QUEUE_TOKEN extends ServiceToken<infer Q> ? Q : never,
): void {
	const Ping = defineJob({
		name: 'ping',
		handle(payload: { address: string }) {
			void payload;
		},
	});

	void queue.dispatch(new Ping(), { address: 'test@example.com' });
	// @ts-expect-error Payloads are checked at the dispatch site.
	void queue.dispatch(new Ping(), { address: 123 });
}
