import type { MailMessage } from './mailer.ts';
import { type MarkdownMailLayoutOptions, renderMarkdownMail } from './markdownMail.ts';

interface MarkdownMailableInput {
	to: string;
	subject: string;
	markdown: string;
	layout?: MarkdownMailLayoutOptions;
}

function buildMarkdownMailMessage(input: MarkdownMailableInput): MailMessage {
	const rendered = renderMarkdownMail(input.markdown, {
		title: input.layout?.title ?? input.subject,
		...input.layout,
	});

	return {
		to: input.to,
		subject: input.subject,
		body: rendered.text,
		html: rendered.html,
	};
}

export { buildMarkdownMailMessage };
