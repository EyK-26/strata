import {
	enumRule,
	integerRule,
	required,
	stringRule,
	validateObject,
	type ValidationSchema,
} from '@getstrata/core/validation/rules';

const schema = {
	name: [required(), stringRule()],
	count: [required(), integerRule()],
	status: [required(), stringRule(), enumRule(['draft', 'active'])],
	page: [integerRule()],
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
