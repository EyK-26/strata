type EventListener = (payload: unknown, signal?: AbortSignal) => void | Promise<void>;

/** Capability for publishing application events; listener ownership stays with composition. */
interface EventDispatcher {
	dispatch(event: string, payload: unknown, signal?: AbortSignal): Promise<void>;
}

class EventBus implements EventDispatcher {
	private readonly listeners = new Map<string, Set<EventListener>>();

	listen(event: string, listener: EventListener): () => void {
		const handlers = this.listeners.get(event) ?? new Set<EventListener>();

		handlers.add(listener);
		this.listeners.set(event, handlers);

		let subscribed = true;

		return () => {
			if (!subscribed) {
				return;
			}

			subscribed = false;

			if (handlers.delete(listener) && handlers.size === 0) {
				this.listeners.delete(event);
			}
		};
	}

	/** Deliver one emission to its initial subscribers, even when a listener fails. */
	async dispatch(event: string, payload: unknown, signal?: AbortSignal): Promise<void> {
		const handlers = this.listeners.get(event);

		if (!handlers) {
			return;
		}

		const failures: unknown[] = [];

		for (const handler of [...handlers]) {
			try {
				await handler(payload, signal);
			} catch (error) {
				failures.push(error);
			}
		}

		if (failures.length > 0) {
			throw new AggregateError(failures, 'Event dispatch failed.');
		}
	}
}

export type { EventDispatcher, EventListener };
export { EventBus };
