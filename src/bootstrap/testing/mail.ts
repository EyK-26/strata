import type { MailDriver, MailMessage } from '@getstrata/core/mail/mailer';

export type RecordedMail = Readonly<Omit<MailMessage, 'signal'>>;

/** A per-test mail driver. Use a fresh recorder per application boot. */
export function createMailRecorder() {
	const messages: RecordedMail[] = [];

	const driver: MailDriver = Object.freeze({
		async send({ signal, to, subject, body, html }: MailMessage) {
			signal?.throwIfAborted();
			messages.push(Object.freeze({ to, subject, body, ...(html === undefined ? {} : { html }) }));
		},
	});

	return Object.freeze({
		driver,
		sent: (): readonly RecordedMail[] => Object.freeze([...messages]),
		clear: () => {
			messages.length = 0;
		},
	});
}
