import { expect, test } from 'bun:test';

import { defineAccountModel } from '../../src/core/database/accountModel';
import {
	createModelDefinition,
	encrypted,
	field,
	modelColumns,
	type ModelFields,
	modelTable,
} from '../../src/core/database/modelAuthoring';

test('the account model holds the framework columns and the application adds its own', () => {
	class User extends defineAccountModel({ fields: { nickname: field.string() } }) {}

	expect(modelTable(User).name).toBe('users');
	expect(modelTable(User).columns).toContain('mfa_last_totp_step');
	expect(modelColumns(User).nickname).toEqual({ type: 'string', nullable: false });
	expect(createModelDefinition(User).attributes.fillable).toEqual(['name']);
});

test('a column of the framework is no field of the application, nor the lookup of one', () => {
	const declaring = (name: string, declared: ModelFields[string]) => () =>
		defineAccountModel({ fields: { [name]: declared } });

	expect(declaring('password', field.string())).toThrow(
		'defineAccountModel already declares password.',
	);
	expect(declaring('workspace_ids', field.json())).toThrow(
		'defineAccountModel already declares workspace_ids.',
	);
	expect(declaring('phone', encrypted({ lookup: 'email_lookup' }))).toThrow(
		'defineAccountModel already declares email_lookup.',
	);
});

test('secret columns stay hidden whatever a subclass hides', () => {
	const secrets = [
		'password',
		'email_lookup',
		'mfa_secret',
		'mfa_recovery_codes',
		'mfa_last_totp_step',
	];

	class Plain extends defineAccountModel() {}

	class Own extends defineAccountModel({ fields: { nickname: field.string() } }) {
		static $hidden = ['nickname', 'password'];
	}

	expect(createModelDefinition(Plain).attributes.hidden).toEqual(secrets);
	expect(createModelDefinition(Own).attributes.hidden).toEqual([...secrets, 'nickname']);
});
