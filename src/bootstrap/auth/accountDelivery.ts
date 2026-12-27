import { appLogger } from '#core/logging/logger';
import {
	MailDeliveryUnavailableError,
	type MailMessage,
	type MailSender,
	markAccountMail,
	transportErrorCodes,
} from '#core/mail/mailer';

/** Writes a log entry about work that is done: a failing log writer must not change its outcome. */
export function logWithoutFailing(write: () => void): void {
	try {
		write();
	} catch {
		// There is nowhere left to report it.
	}
}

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
		| 'Registration notice'
		| 'Email change verification'
		| 'Verification resend'
		| 'Workspace invitation',
): Promise<boolean> {
	try {
		await sender.send(markAccountMail(message));

		return true;
	} catch (error) {
		// Resend is an explicit delivery request. The other flows have already
		// succeeded or must keep their public response independent of account state.
		if (purpose === 'Verification resend') {
			throw new MailDeliveryUnavailableError(error);
		}

		logWithoutFailing(() =>
			appLogger.error(`${purpose} mail delivery failed`, { codes: transportErrorCodes(error) }),
		);

		return false;
	}
}
