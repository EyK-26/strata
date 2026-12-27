import { expect, test } from 'bun:test';

import { defineModel, field } from '#core/database/modelAuthoring';

class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}

test('a query outside a request, job or command says where it ran', () => {
	expect(() => Note.query()).toThrow(
		'Queries require an active model scope: this query ran outside a request, job or command',
	);
});
