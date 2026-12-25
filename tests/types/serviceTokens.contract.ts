import { createServiceToken as bootstrapToken } from '@getstrata/bootstrap/contracts';
import { defineEventListener } from '@getstrata/bootstrap/listeners';
import { createServiceToken as rootToken } from '@getstrata/core';
/** Compiled by check; intentionally not executed. */
import { type AppDependencies, resolveService } from '@getstrata/core/contracts/di';
import { service, valueService } from '@getstrata/core/contracts/services';
import {
	createServiceToken,
	type ServiceResolver,
	type ServiceToken,
} from '@getstrata/core/contracts/token';
import { defineDurableListener } from '@getstrata/core/events/outbox';
import { defineJob, type QueueDispatcher } from '@getstrata/core/queue';

export function serviceTokenContracts(
	dependencies: AppDependencies,
	services: ServiceResolver,
): void {
	const count = createServiceToken<number>('app.count');

	const rootValue: number = services.resolve(rootToken<number>('app.root'));

	const bootstrapValue: number = services.resolve(bootstrapToken<number>('app.bootstrap'));

	void rootValue;
	void bootstrapValue;
	const name = createServiceToken<string>('app.name');

	valueService(count, 1);
	service(count, { create: () => 2 });
	const values: number[] = [services.resolve(count), resolveService(dependencies, count)];

	void values;
	// @ts-expect-error A typed token cannot declare a different service.
	valueService(count, 'wrong');
	// @ts-expect-error Factory results are checked against the token, not widened into a union.
	service(count, { create: () => 'wrong' });
	// @ts-expect-error An explicit generic cannot bypass the typed key.
	services.resolve<string>(count);
	// @ts-expect-error Service resolution cannot bypass the token.
	resolveService<string>(dependencies, count);
	// @ts-expect-error Typed tokens are invariant even when the service is a subtype.
	const widened: ServiceToken<string | number> = name;

	void widened;
	// @ts-expect-error Services are resolved by token, not by string.
	services.resolve<string>('app.role');
	// @ts-expect-error Membership queries take a token.
	services.has('app.role');
	// @ts-expect-error Dependency helper requires a typed token.
	resolveService(dependencies, 'app.role');
}

export function namedHandlerServices(queue: QueueDispatcher) {
	const role = createServiceToken<{ name: string }>('app.role');

	const Notify = defineJob({
		name: 'notify',
		dependencies: { role },
		handle(payload: { address: string }, context, services) {
			const label: string = services.role.name;

			const address: string = payload.address;

			context.signal.throwIfAborted();
			void [label, address];
			// @ts-expect-error The handler receives its named set of services.
			void services.other;
			// @ts-expect-error The handler does not receive a service locator.
			void context.services;
		},
	});

	void queue.dispatch(new Notify(), { address: 'test@example.com' });
	// @ts-expect-error Payloads are checked at the dispatch site.
	void queue.dispatch(new Notify(), { address: 123 });

	defineEventListener('order.paid', {
		dependencies: { role },
		handle(payload, { signal }, { role }) {
			const label: string = role.name;

			signal.throwIfAborted();
			// @ts-expect-error Application event payloads require runtime validation.
			void payload.id;
			void label;
		},
	});

	defineDurableListener({
		name: 'notify-role',
		event: 'order.paid',
		dependencies: { role },
		handle(event, context, { role }) {
			const label: string = role.name;

			context.signal.throwIfAborted();
			void [label, event.id];
		},
	});
}
