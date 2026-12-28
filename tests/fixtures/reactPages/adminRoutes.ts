/** A resource, for the form types of its actions; nothing serves it. */
import { defineModel, field } from '@getstrata/framework/model';
import { type Context, defineRoutes, post, resource } from '@getstrata/framework/routes';
import { rule, WebFormRequest } from '@getstrata/framework/validation';

class StoreNote extends WebFormRequest.rules({ body: [rule.required(), rule.string()] }) {}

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
