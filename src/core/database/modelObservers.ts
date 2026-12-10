import type { ModelObserver } from '@getstrata/core/database/definitions';

import { getBindingPorts } from '#strata-orm-internal';

import { getModelBinding } from './modelAccess.ts';
import type { AnyModel } from './modelQuery.ts';

async function runObservers(
	entity: AnyModel,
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
