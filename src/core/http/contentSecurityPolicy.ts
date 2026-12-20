import type { FrontendMode } from '../runtime/frontendMode';

type CspDirectiveValue = string | string[] | false;

interface ContentSecurityPolicyDirectives {
	[directive: string]: CspDirectiveValue;
}

interface ContentSecurityPolicyOptions {
	readonly frontendMode?: FrontendMode;
	readonly production?: boolean;
	/** Full HTML Content-Security-Policy. Replaces the default policy for pages. */
	csp?: string;
	/** Alias for `csp`. */
	htmlCsp?: string;
	/** Merge extra sources into the HTML baseline. `false` removes a directive. */
	directives?: ContentSecurityPolicyDirectives;
}

interface ResolveContentSecurityPolicyOptions extends ContentSecurityPolicyOptions {
	nonce?: string;
}

const API_DIRECTIVES: Record<string, string[]> = {
	'default-src': ["'none'"],
	'frame-ancestors': ["'none'"],
	'base-uri': ["'none'"],
};

const PAGE_DIRECTIVES: Record<string, string[]> = {
	'default-src': ["'self'"],
	'script-src': ["'self'"],
	'style-src': ["'self'"],
	'connect-src': ["'self'"],
	'img-src': ["'self'", 'data:', 'https:'],
	'font-src': ["'self'"],
	'media-src': ["'self'", 'https:'],
	'frame-src': [
		'https://www.youtube.com',
		'https://www.youtube-nocookie.com',
		'https://player.vimeo.com',
	],
	'form-action': ["'self'"],
	'frame-ancestors': ["'none'"],
	'base-uri': ["'self'"],
};

function generateCspNonce(): string {
	const bytes = new Uint8Array(16);

	crypto.getRandomValues(bytes);

	return Buffer.from(bytes).toString('base64');
}

function cloneDirectives(source: Record<string, string[]>): Record<string, string[]> {
	const copy: Record<string, string[]> = {};

	for (const [directive, values] of Object.entries(source)) {
		copy[directive] = [...values];
	}

	return copy;
}

function normalizeSources(value: string | string[]): string[] {
	if (Array.isArray(value)) {
		return value.flatMap((item) => item.split(/\s+/).filter(Boolean));
	}

	return value.split(/\s+/).filter(Boolean);
}

function mergeDirectives(
	base: Record<string, string[]>,
	extra?: ContentSecurityPolicyDirectives,
): Record<string, string[]> {
	const merged = cloneDirectives(base);

	for (const [directive, value] of Object.entries(extra ?? {})) {
		if (value === false) {
			delete merged[directive];
			continue;
		}

		const sources = normalizeSources(value);

		const existing = merged[directive] ?? [];

		merged[directive] = [...existing, ...sources.filter((source) => !existing.includes(source))];
	}

	return merged;
}

function serializeDirectives(directives: Record<string, string[]>): string {
	return Object.entries(directives)
		.map(([directive, values]) =>
			values.length > 0 ? `${directive} ${values.join(' ')}` : directive,
		)
		.join('; ');
}

function applyNonce(
	directives: Record<string, string[]>,
	nonce?: string,
): Record<string, string[]> {
	if (!nonce) {
		return directives;
	}

	const token = `'nonce-${nonce}'`;

	const next = cloneDirectives(directives);

	for (const directive of ['script-src', 'style-src']) {
		const values = next[directive] ?? ["'self'"];

		if (!values.includes(token)) {
			next[directive] = [...values, token];
		}
	}

	return next;
}

function htmlBaselineDirectives(mode: FrontendMode = 'api'): Record<string, string[]> {
	return cloneDirectives(mode === 'react' ? PAGE_DIRECTIVES : API_DIRECTIVES);
}

const STRICT_API_POLICY = serializeDirectives(API_DIRECTIVES);

function strictApiContentSecurityPolicy(): string {
	return STRICT_API_POLICY;
}

function pageContentSecurityPolicy(nonce?: string): string {
	return serializeDirectives(applyNonce(cloneDirectives(PAGE_DIRECTIVES), nonce));
}

function resolveHtmlContentSecurityPolicy(
	options: ResolveContentSecurityPolicyOptions = {},
): string {
	const override = options.htmlCsp ?? options.csp;

	if (override) {
		return override;
	}

	return serializeDirectives(
		applyNonce(
			mergeDirectives(htmlBaselineDirectives(options.frontendMode), options.directives),
			options.nonce,
		),
	);
}

function resolveContentSecurityPolicy(
	response: Response,
	options: ResolveContentSecurityPolicyOptions = {},
): string {
	const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';

	if (!contentType.includes('text/html')) {
		return strictApiContentSecurityPolicy();
	}

	return resolveHtmlContentSecurityPolicy(options);
}

export type { ContentSecurityPolicyDirectives, ContentSecurityPolicyOptions };
export {
	generateCspNonce,
	resolveContentSecurityPolicy,
	resolveHtmlContentSecurityPolicy,
	pageContentSecurityPolicy,
	strictApiContentSecurityPolicy,
};
