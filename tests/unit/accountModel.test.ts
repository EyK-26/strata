import { expect, test } from 'bun:test';

import { defineAccountModel, field, modelColumns, modelTable } from '../../src/core/database/model';
import { createClassModelDefinition } from '../../src/core/database/modelAuthoring';

test('the account model holds the framework columns and the application adds its own', () => {
	class User extends defineAccountModel({ fields: { nickname: field.string() } }) {}

	expect(modelTable(User).name).toBe('users');
	expect(modelTable(User).columns).toContain('mfa_last_totp_step');
	expect(modelColumns(User).nickname).toEqual({ type: 'string', nullable: false });
	expect(createClassModelDefinition(User).attributes.fillable).toEqual(['name']);
	expect(() => defineAccountModel({ fields: { password: field.string() } })).toThrow(
		'defineAccountModel already declares password.',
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

	expect(createClassModelDefinition(Plain).attributes.hidden).toEqual(secrets);
	expect(createClassModelDefinition(Own).attributes.hidden).toEqual([...secrets, 'nickname']);
});
