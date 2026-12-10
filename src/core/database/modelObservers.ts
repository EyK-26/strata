import type { ModelObserver } from '@getstrata/core/database/definitions';

import { getBindingPorts } from '#strata-orm-internal';

import type { Model } from './model.ts';
import { getModelBinding } from './modelAccess.ts';

async function runObservers<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
	event: keyof ModelObserver<unknown>,
): Promise<boolean> {
	const binding = getModelBinding(entity);

	getBindingPorts(binding).assertActive();
	for (const observer of getBindingPorts(binding).observers) {
		const callback = observer[event];

		if (callback && (await callback.call(observer, entity)) === false) {
			return false;
		}
	}

	return true;
}

export { runObservers };
