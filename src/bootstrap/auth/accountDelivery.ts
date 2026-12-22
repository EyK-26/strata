import { MailDeliveryUnavailableError } from '@getstrata/core/errors/http';
import { appLogger } from '@getstrata/core/logging/logger';
import {
	type MailMessage,
	type MailSender,
	transportErrorCodes,
} from '@getstrata/core/mail/mailer';

/** Only delivery runs here. Token preparation and commit failures must still propagate. */
export async function deliverAccountMail(
	sender: MailSender,
	message: MailMessage,
	purpose:
		| 'Password reset'
		| 'Registration verification'
		| 'Email change verification'
		| 'Verification resend',
): Promise<void> {
	try {
		await sender.send(message);
	} catch (error) {
		// Resend is an explicit delivery request. The other flows have already
		// succeeded or must keep their public response independent of account state.
		if (purpose === 'Verification resend') {
			throw new MailDeliveryUnavailableError(transportErrorCodes(error));
		}

		try {
			appLogger.error(`${purpose} mail delivery failed`, { codes: transportErrorCodes(error) });
		} catch {
			// A failing log writer must not change the outcome either.
		}
	}
}
