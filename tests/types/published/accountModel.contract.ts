/** Compiled against source and packed declarations; never executed. */
import { defineAccountModel, encrypted, field } from '@getstrata/framework/model';

class User extends defineAccountModel({
	fields: {
		bio: field.nullable(field.string()),
		born_on: field.date(),
		phone: encrypted(),
	},
}) {
	initial(): string {
		return this.get('name').charAt(0);
	}
}

class Plain extends defineAccountModel() {}

export async function accountModelContract(input: { bio: string }): Promise<void> {
	const changed = await User.updateProfile(1, { bio: input.bio, born_on: '1990-02-28' });

	const initial: string | undefined = changed?.initial();

	const bio: string | null | undefined = changed?.get('bio');

	await User.updateProfile(1, { ...input, phone: '+32 470 12 34 56' });
	await Plain.updateProfile(1, {});

	// @ts-expect-error A value has the type of its field.
	await User.updateProfile(1, { bio: 1 });
	// @ts-expect-error An unknown column is no field.
	await User.updateProfile(1, { biography: input.bio });
	// @ts-expect-error The address is the framework's.
	await User.updateProfile(1, { email: 'ada@example.test' });
	// @ts-expect-error The name is the framework's.
	await User.updateProfile(1, { bio: input.bio, name: 'Ada' });
	// @ts-expect-error The password is the framework's.
	await User.updateProfile(1, { password: 'secret' });
	// @ts-expect-error The state of an account is the framework's.
	await User.updateProfile(1, { is_active: true });
	// @ts-expect-error The second factor is the framework's.
	await User.updateProfile(1, { mfa_enabled: false });
	// @ts-expect-error The list of workspaces follows the memberships.
	await User.updateProfile(1, { workspace_ids: [1] });
	// @ts-expect-error The id is the record's.
	await User.updateProfile(1, { id: 2 });
	// @ts-expect-error The database sets the timestamps.
	await User.updateProfile(1, { updated_at: new Date() });

	const wider = { bio: input.bio, is_admin: true };

	// @ts-expect-error A framework column is refused in any object.
	await User.updateProfile(1, wider);
	// @ts-expect-error Also by a model without fields of its own.
	await Plain.updateProfile(1, { is_admin: true });

	void initial;
	void bio;
}
