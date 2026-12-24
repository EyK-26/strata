import { parseFormBody as parseCoreFormBody } from '@getstrata/core/http/parseFormBody';

export {
	type CsrfProtectionOptions,
	createCsrfProtection,
} from '@getstrata/core/http/csrfProtection';

export interface ParsedForm {
	fields: Record<string, string>;
	files: Record<string, File>;
}

/** One value per field, split from files; decoding and malformed-body handling belong to the core parser. */
export async function parseFormBody(request: Request): Promise<ParsedForm> {
	const entries = await parseCoreFormBody(request, { preserveRepeated: true });

	const fields = new Map<string, string>();

	const files = new Map<string, File>();

	for (const [key, values] of Object.entries(entries)) {
		for (const value of values) {
			if (typeof value === 'string') {
				fields.set(key, value);
			} else {
				files.set(key, value);
			}
		}
	}

	return { fields: Object.fromEntries(fields), files: Object.fromEntries(files) };
}
