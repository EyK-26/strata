import { validateObject, required, integerRule, positiveIntegerRule } from '/home/user/strata/src/core/validation/rules';
import { readRequiredString, parseJsonBody } from '/home/user/strata/src/core/http/validation';
import { errorResponse } from '/home/user/strata/src/core/http/response';

const out = validateObject({ quantity: ' 42 ', priority: '7' }, { quantity: [required(), positiveIntegerRule()], priority: [integerRule()] });
console.log('validated output:', JSON.stringify(out), 'typeof quantity =', typeof out.quantity);

async function show(label: string, fn: () => unknown) {
  try { await fn(); } catch (e) { const r = errorResponse(e); console.log(`${label}: ${r.status} ${await r.text()}`); }
}
await show('rules.validateObject missing name', () => validateObject({}, { name: [required()] }));
await show('http/validation readRequiredString missing name', () => readRequiredString({}, 'name'));
await show('malformed JSON body', () => parseJsonBody(new Request('http://x', { method: 'POST', body: '{"a":' }), (p) => p));
await show('JSON array body', () => parseJsonBody(new Request('http://x', { method: 'POST', body: '[1]' }), (p) => validateObject(p, {})));
