import { appLogger } from '@getstrata/core/logging/logger';
import {
	type MailMessage,
	type MailSender,
	transportErrorCodes,
} from '@getstrata/core/mail/mailer';

/** Only for neutral public flows, once the token has committed. */
export async function deliverNeutralMail(
	sender: MailSender,
	message: MailMessage,
	purpose: 'Password reset' | 'Registration verification',
): Promise<void> {
	try {
		await sender.send(message);
	} catch (error) {
		try {
			appLogger.error(`${purpose} mail delivery failed`, { codes: transportErrorCodes(error) });
		} catch {
			// A failing log writer must not reveal that the account exists either.
		}
	}
}
