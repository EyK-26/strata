import { createServiceToken as bootstrapToken } from '@getstrata/bootstrap/contracts';
import { defineJob } from '@getstrata/bootstrap/jobs';
import { defineDurableListener, defineEventListener } from '@getstrata/bootstrap/listeners';
import type { UrlFor } from '@getstrata/bootstrap/routes';
import { createServiceToken as rootToken } from '@getstrata/core';
/** Compiled by check; intentionally not executed. */
import { type AppDependencies, resolveService } from '@getstrata/core/contracts/di';
import { service, valueService } from '@getstrata/core/contracts/services';
import {
	createServiceToken,
	type ServiceResolver,
	type ServiceToken,
} from '@getstrata/core/contracts/token';
import { createNotificationDispatcher } from '@getstrata/core/notifications';
import type { QueueDispatcher } from '@getstrata/core/queue';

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

export function handlerServicesContracts(queue: QueueDispatcher) {
	const role = createServiceToken<{ name: string }>('app.role');

	const Notify = defineJob({
		name: 'notify',
		handle(payload: { address: string }, context, services) {
			const label: string = services.resolve(role).name;

			// The names it takes are those of the application that compiles this.
			const url: UrlFor = services.url;

			const address: string = payload.address;

			context.signal.throwIfAborted();
			// The queued form of a notification: a job that sends it through the services.
			void createNotificationDispatcher(services.mail);
			void [label, url, address];
			// @ts-expect-error `services` has the members of a controller's, and no others.
			void services.other;
			// @ts-expect-error The attempt context does not repeat the services.
			void context.services;
		},
	});

	void queue.dispatch(new Notify(), { address: 'test@example.com' });
	// @ts-expect-error Payloads are checked at the dispatch site.
	void queue.dispatch(new Notify(), { address: 123 });

	defineEventListener('order.paid', (payload, { signal }, services) => {
		const label: string = services.resolve(role).name;

		signal.throwIfAborted();
		// @ts-expect-error Application event payloads require runtime validation.
		void payload.id;
		void label;
	});

	defineDurableListener({
		name: 'notify-role',
		event: 'order.paid',
		handle(event, context, services) {
			const label: string = services.resolve(role).name;

			context.signal.throwIfAborted();
			void [label, event.id];
		},
	});
}
