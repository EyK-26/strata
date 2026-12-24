/** Compiled against source and packed declarations; controllers need no internal tokens. */
import type { AppModule, ModuleServices } from '@getstrata/bootstrap';
import { defineRoutes, post } from '@getstrata/bootstrap/routes';
import { Job, type QueueDispatcher } from '@getstrata/core/queue';

class SendReceipt extends Job<{ orderId: number }> {
	async handle(_payload: { orderId: number }) {}
}

class ReceiptController {
	constructor(private readonly services: ModuleServices) {}

	async submit() {
		await this.services.queue.dispatch(new SendReceipt(), { orderId: 7 });

		return { queued: true };
	}
}

export const receiptModule: AppModule = {
	name: 'receipts',
	routes: defineRoutes({
		receipts: post('/receipts', [ReceiptController, 'submit'], { auth: 'required' }),
	}),
	webRoutes: defineRoutes({
		receipts: post('/receipts', [ReceiptController, 'submit'], { auth: 'verified' }),
	}),
};

export function moduleQueueServicesContract(context: { services: ModuleServices }): void {
	const queue: QueueDispatcher = context.services.queue;

	const notAny: 0 extends 1 & ModuleServices['queue'] ? never : true = true;

	void [queue, notAny];
	context.services.queue.dispatch(new SendReceipt(), { orderId: 7 });
	// @ts-expect-error Payloads retain the job's declared field types.
	context.services.queue.dispatch(new SendReceipt(), { orderId: 'wrong' });
	// @ts-expect-error Dispatch consumers do not own queue shutdown.
	context.services.queue.close();
	// @ts-expect-error Replay belongs to deliberate command recovery, never controllers.
	context.services.queue.replay(new SendReceipt(), { orderId: 7 }, 'stored-id');
	// @ts-expect-error Composition owns the selected service, not controllers.
	context.services.queue = queue;
}
