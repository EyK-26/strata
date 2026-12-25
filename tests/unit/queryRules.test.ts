import { expect, test } from 'bun:test';

import { ValidationError } from '@getstrata/core/errors/http';
import { QueryFormRequest } from '@getstrata/core/http/formRequest';
import { rule } from '@getstrata/core/validation/rules';

class Search extends QueryFormRequest.rules({
	term: [rule.required(), rule.string()],
	page: [rule.integer({ minimum: 1 })],
	archived: [rule.boolean()],
	tags: [rule.array(rule.string())],
}) {}

const search = (query: string) =>
	new Search().validate(new Request(`https://app.test/search?${query}`));

test('query rules read the text of the query the way a form reads its fields', () => {
	expect(search('term=%20shoes%20&page=2&archived=on&tags=a&tags=b&other=1')).toEqual({
		term: 'shoes',
		page: 2,
		archived: true,
		tags: ['a', 'b'],
	});
	// What was not sent stays absent: no checkbox was left unchecked.
	expect(search('term=shoes&tags[]=a')).toEqual({ term: 'shoes', tags: ['a'] });
});

test('query rules refuse a missing, malformed or repeated value', () => {
	for (const query of ['', 'term=a&page=0', 'term=a&term=b']) {
		expect(() => search(query)).toThrow(ValidationError);
	}

	expect(() => new Search().validate()).toThrow(ValidationError);
});
