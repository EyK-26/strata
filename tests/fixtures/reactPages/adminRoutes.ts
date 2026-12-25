/** A resource, for the form types of its actions; nothing serves it. */
import { defineModel, field } from '@getstrata/core/database/model';
import { WebFormRequest } from '@getstrata/core/http/webFormRequest';
import { required, stringRule } from '@getstrata/core/validation/rules';

import { type Context, defineRoutes, post, resource } from '../../../src/bootstrap/routes';

class StoreNote extends WebFormRequest.rules({ body: [required(), stringRule()] }) {}

class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}

class NoteController {
	index() {
		return [];
	}
	store(_context: Context<{ input: typeof StoreNote }>) {
		return {};
	}
	destroy() {}
	pin() {}
}

const admin = defineRoutes({
	notes: resource('/notes', NoteController, {
		model: Note,
		only: ['index', 'store', 'destroy'],
		input: { store: StoreNote },
		routes: { pin: post('/:id/pin', 'pin') },
	}),
});

export { admin };
