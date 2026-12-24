import { expect, test } from 'bun:test';

import { ControllerActions } from '../../../packages/strata-starter/src/controllerActions';

test('a controller refuses a second method of one name and a handler that is no arrow', () => {
	const actions = new ControllerActions('PostController');

	actions.add('index', 'async (request) => request');
	expect(() => actions.add('index', 'async () => 1')).toThrow('Duplicate PostController.index');
	actions.add('show', 'show');
	expect(() => actions.render()).toThrow('Missing arrow for PostController.show');
});
