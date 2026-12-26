/** A validation endpoint is a route handler as it stands. */
import { defineRoutes, post } from '../../packages/strata-framework/src/routes';
import {
	FormRequest,
	rule,
	validationEndpoint,
} from '../../packages/strata-framework/src/validation';

class StoreOrder extends FormRequest.rules({ title: [rule.required(), rule.string()] }) {}

export const routes = defineRoutes({
	validate: post('/orders/validate', validationEndpoint(StoreOrder)),
});
