import { FormRequest } from '@getstrata/core/http/formRequest';
import type { OpenApiSchema } from '@getstrata/core/openapi/registeredRoute';
import { rule, validateObject, type ValidationSchema } from '@getstrata/core/validation/rules';

const schema = {
	name: [rule.required(), rule.string()],
	count: [rule.required(), rule.integer()],
	status: [rule.required(), rule.string(), rule.enum(['draft', 'active'])],
	page: [rule.integer()],
} as const satisfies ValidationSchema;

const result = validateObject({ name: 'Relay', count: '2', status: 'draft' }, schema);

const name: string = result.name;

const count: number = result.count;

const status: 'draft' | 'active' = result.status;

const page: number | undefined = result.page;

// @ts-expect-error Coerced integers are numbers, never retained form strings.
const retainedString: string = result.count;

// @ts-expect-error Optional fields require an undefined check.
const requiredPage: number = result.page;

// @ts-expect-error Only schema fields are returned.
result.unvalidated;
// @ts-expect-error Enum members retain their literal union.
const unsupportedStatus: 'removed' = result.status;

void [name, count, status, page, retainedString, requiredPage, unsupportedStatus];

class StoreCheckout extends FormRequest.rules({
	items: [
		rule.required(),
		rule.array(
			rule.object({
				quantity: [rule.integer(), rule.optional().default(1)],
				method: [rule.enum(['pickup', 'delivery'])],
				numericFlag: [rule.boolean(), rule.number()],
				note: [rule.optional().default('No note')],
			}),
		),
	],
}) {}

type Checkout = ReturnType<StoreCheckout['validatePayload']>;

const checkout: Checkout = new StoreCheckout().validatePayload({
	items: [{ numericFlag: '1' }],
});

const item = checkout.items[0];

if (item) {
	const quantity: number = item.quantity;

	const method: 'pickup' | 'delivery' | undefined = item.method;

	const numericFlag: boolean | undefined = item.numericFlag;

	// @ts-expect-error A default alone does not constrain an explicitly supplied value.
	const note: string = item.note;

	void [quantity, method, numericFlag, note];
}

const checkoutSchema: OpenApiSchema = StoreCheckout.schema;

void checkoutSchema;
