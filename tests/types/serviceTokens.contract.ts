import { createServiceToken as bootstrapToken } from '@getstrata/bootstrap/contracts';
import { defineEventListener } from '@getstrata/bootstrap/discoverListeners';
import type { HttpKernel } from '@getstrata/bootstrap/httpKernel';
import { createServiceToken as rootToken } from '@getstrata/core';
/** Compiled by check; intentionally not executed. */
import {
	createServiceToken,
	ServiceContainer,
	type ServiceContainerLike,
	type ServiceToken,
} from '@getstrata/core/contracts/container';
import { type AppDependencies, resolveService } from '@getstrata/core/contracts/di';
import { defineDurableListener } from '@getstrata/core/events/outbox';
import { defineJob, type QueueDispatcher } from '@getstrata/core/queue';

export function serviceTokenContracts(dependencies: AppDependencies): void {
	const container = new ServiceContainer();

	const count = createServiceToken<number>('app.count');

	const rootValue: number = container.resolve(rootToken<number>('app.root'));

	const bootstrapValue: number = container.resolve(bootstrapToken<number>('app.bootstrap'));

	void rootValue;
	void bootstrapValue;
	const name = createServiceToken<string>('app.name');

	container.set(count, 1);
	container.singleton(count, () => 2);
	container.bind(count, () => 3);
	container.instance(count, 4);
	const values: number[] = [container.get(count), container.resolve(count), container.make(count)];

	const facade: ServiceContainerLike = container;

	values.push(facade.resolve(count), resolveService(dependencies, count));
	void values;
	// @ts-expect-error A typed token cannot register a different service.
	container.set(count, 'wrong');
	// @ts-expect-error Factory results are checked against the token, not widened into a union.
	container.singleton(count, () => 'wrong');
	// @ts-expect-error Transient factory results must match.
	container.bind(count, () => 'wrong');
	// @ts-expect-error Instances must match.
	container.instance(count, 'wrong');
	// @ts-expect-error An explicit generic cannot bypass the typed key through another overload.
	container.resolve<string>(count);
	// @ts-expect-error Get preserves the service type.
	container.get<string>(count);
	// @ts-expect-error Make preserves the service type.
	container.make<string>(count);
	// @ts-expect-error Container-like contracts retain typed resolution.
	facade.resolve<string>(count);
	// @ts-expect-error Service resolution cannot bypass the token.
	resolveService<string>(dependencies, count);
	// @ts-expect-error Typed tokens are invariant even when the service is a subtype.
	const widened: ServiceToken<string | number> = name;

	void widened;
	// @ts-expect-error Services are registered by token, not by string.
	container.set('legacy', 'value');
	// @ts-expect-error Services are resolved by token, not by string.
	container.resolve<string>('legacy');
	// @ts-expect-error Eager initialization takes a token.
	container.initialize('legacy', () => 1, new AbortController().signal);
	// @ts-expect-error Alias targets must carry the same invariant service type.
	container.alias(count, name);
	// @ts-expect-error Membership queries take a token.
	container.has('legacy');
	// @ts-expect-error Dependency helper requires a typed token.
	resolveService(dependencies, 'legacy');
}

export function namedHandlerServices(queue: QueueDispatcher, kernel: HttpKernel) {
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

	kernel.routeWithServices({ role }, (_request, _ports, { role }) => new Response(role.name));
}
