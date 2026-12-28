import {
	formDataToRecord,
	formDataToRepeatedRecord,
	parseFormBody,
} from '#core/http/parseFormBody';

const form = new FormData();

const single: Record<string, string> = formDataToRecord(form);

const preserved: Record<string, (string | File)[]> = formDataToRepeatedRecord(form);

const numeric: Record<string, number[]> = formDataToRepeatedRecord(new Map([['count', 2]]));

const request = new Request('http://example.test');

const parsed: Promise<Record<string, (string | File)[]>> = parseFormBody(request, {
	preserveRepeated: true,
});

void single;
void preserved;
void numeric;
void parsed;

const dynamic = parseFormBody(request, { preserveRepeated: Math.random() > 0.5 });

// Files remain possible when configuration chooses preservation at runtime.
// @ts-expect-error a dynamic opt-in cannot promise string-only field arrays.
const textOnly: Promise<Record<string, string> | Record<string, string[]>> = dynamic;

void textOnly;
