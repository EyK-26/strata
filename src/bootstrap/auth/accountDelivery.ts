import { appLogger } from '@getstrata/core/logging/logger';
import {
	MailDeliveryUnavailableError,
	type MailMessage,
	type MailSender,
	transportErrorCodes,
} from '@getstrata/core/mail/mailer';

/**
 * Only delivery runs here. Token preparation and commit failures must still propagate.
 * Resolves to whether the message was handed over, for a caller that must undo something.
 */
export async function deliverAccountMail(
	sender: MailSender,
	message: MailMessage,
	purpose:
		| 'Password reset'
		| 'Registration verification'
		| 'Email change verification'
		| 'Verification resend'
		| 'Workspace invitation',
): Promise<boolean> {
	try {
		await sender.send(message);

		return true;
	} catch (error) {
		// Resend is an explicit delivery request. The other flows have already
		// succeeded or must keep their public response independent of account state.
		if (purpose === 'Verification resend') {
			throw new MailDeliveryUnavailableError(error);
		}

		try {
			appLogger.error(`${purpose} mail delivery failed`, { codes: transportErrorCodes(error) });
		} catch {
			// A failing log writer must not change the outcome either.
		}

		return false;
	}
}
