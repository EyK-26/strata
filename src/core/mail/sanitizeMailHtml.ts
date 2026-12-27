const ALLOWED_TAGS = new Set([
	'a',
	'blockquote',
	'br',
	'code',
	'em',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'hr',
	'li',
	'ol',
	'p',
	'pre',
	'strong',
	'ul',
]);

/** The attribute as written in the source; only a literal web or mail address is kept. */
function isSafeHref(value: string): boolean {
	return /^(https?:|mailto:)/i.test(value.trim());
}

/**
 * Keeps the allowed tags, without attributes but a link's web or mail address. It works on
 * rendered Markdown, where the parser has escaped any HTML the source held.
 */
function sanitizeMailHtml(html: string): string {
	return new HTMLRewriter()
		.on('*', {
			element(element) {
				if (!ALLOWED_TAGS.has(element.tagName)) {
					element.removeAndKeepContent();

					return;
				}

				for (const [name, value] of [...element.attributes]) {
					if (element.tagName !== 'a' || name !== 'href' || !isSafeHref(value)) {
						element.removeAttribute(name);
					}
				}
			},
		})
		.transform(html);
}

export { sanitizeMailHtml };
