import { formDataToRecord, formDataToRepeatedRecord } from '#core/http/parseFormBody';

const form = new FormData();

const single: Record<string, string> = formDataToRecord(form);

const preserved: Record<string, (string | File)[]> = formDataToRepeatedRecord(form);

const numeric: Record<string, number[]> = formDataToRepeatedRecord(new Map([['count', 2]]));

void single;
void preserved;
void numeric;
