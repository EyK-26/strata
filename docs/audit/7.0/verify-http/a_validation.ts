import { validateObject, required, integerRule, positiveIntegerRule, stringRule, maxLength } from '/home/user/strata/src/core/validation/rules';
import { readRequiredString, parseJsonBody } from '/home/user/strata/src/core/http/validation';
import { errorResponse } from '/home/user/strata/src/core/http/response';

const out = validateObject({ quantity: ' 42 ', priority: '7', name: '  Widget  ', extra: 'ignored' }, {
  quantity: [required(), positiveIntegerRule()],
  priority: [integerRule()],
  name: [required(), stringRule(), maxLength(3)],
});
console.log('unexpected: no error');
