import type { ModuleServices } from '../../packages/strata-framework/src/application';
/** Who can be sent a notification: the signed-in user as it is, and no record without an address. */
import type { AuthUser } from '../../packages/strata-framework/src/auth';
import type { Notification } from '../../packages/strata-framework/src/mail';
import { defineModel, field } from '../../packages/strata-framework/src/model';

class Customer extends defineModel({
	table: 'customers',
	fields: { id: field.number(), email: field.string() },
}) {}

class Project extends defineModel({
	table: 'projects',
	fields: { id: field.number(), name: field.string() },
}) {}

export async function send(
	notifications: ModuleServices['notifications'],
	notification: Notification,
	user: AuthUser,
): Promise<void> {
	await notifications.send(user, notification);
	await notifications.send({ id: 1, email: 'a@example.test' }, notification);

	const customer = await Customer.findOrFail(1);

	await notifications.send(customer, notification);

	const project = await Project.findOrFail(1);

	// @ts-expect-error A project has no address.
	await notifications.send(project, notification);
}
