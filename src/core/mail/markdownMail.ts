import { language } from '../language/language.ts';

import { sanitizeMailHtml } from './sanitizeMailHtml.ts';

interface MarkdownMailLayoutOptions {
	title?: string;
	preview?: string;
	footer?: string;
}

interface RenderedMarkdownMail {
	html: string;
	text: string;
}

function stripMarkdown(markdown: string): string {
	return markdown
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/\*([^*]+)\*/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
		.replace(/^[-*]\s+/gm, '• ')
		.replace(/```[\s\S]*?```/g, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function markdownToHtml(markdown: string): string {
	// HTML in the source, often text a user typed, is shown as written and never becomes markup.
	return sanitizeMailHtml(Bun.markdown.html(markdown, { noHtmlBlocks: true, noHtmlSpans: true }));
}

function wrapMarkdownMailLayout(bodyHtml: string, options: MarkdownMailLayoutOptions = {}): string {
	const title = Bun.escapeHTML(options.title ?? '');

	const preview = Bun.escapeHTML(options.preview ?? '');

	const footer = Bun.escapeHTML(options.footer ?? '');

	return `<!DOCTYPE html>
<html lang="${language()}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${title ? `<title>${title}</title>` : ''}
  <style>
    body { font-family: system-ui, sans-serif; line-height: 1.5; color: #111827; background: #f9fafb; margin: 0; padding: 24px; }
    .container { max-width: 640px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; }
    .header { padding: 20px 24px; border-bottom: 1px solid #e5e7eb; font-weight: 600; }
    .content { padding: 24px; }
    .footer { padding: 16px 24px; border-top: 1px solid #e5e7eb; color: #6b7280; font-size: 14px; }
    a { color: #2563eb; }
    code { background: #f3f4f6; padding: 2px 4px; border-radius: 4px; }
    pre { background: #111827; color: #f9fafb; padding: 12px; border-radius: 6px; overflow-x: auto; }
  </style>
</head>
<body>
  ${preview ? `<span style="display:none;max-height:0;overflow:hidden;">${preview}</span>` : ''}
  <div class="container">
    ${title ? `<div class="header">${title}</div>` : ''}
    <div class="content">${bodyHtml}</div>
    ${footer ? `<div class="footer">${footer}</div>` : ''}
  </div>
</body>
</html>`;
}

function renderMarkdownMail(
	markdown: string,
	options: MarkdownMailLayoutOptions = {},
): RenderedMarkdownMail {
	const bodyHtml = markdownToHtml(markdown.trim());

	const html = wrapMarkdownMailLayout(bodyHtml, options);

	const text = stripMarkdown(markdown);

	return { html, text };
}

export type { MarkdownMailLayoutOptions };
export { markdownToHtml, renderMarkdownMail, stripMarkdown, wrapMarkdownMailLayout };
