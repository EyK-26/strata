import { transportErrorCodes } from '../logging/transportErrorCodes';

/** Preserve only allowlisted diagnostics when an explicit delivery request fails. */
export class MailDeliveryUnavailableError extends Error {
	readonly codes: readonly string[];

	constructor(failure: unknown) {
		super('Mail delivery is unavailable. Try again later.');
		this.codes = transportErrorCodes(failure);
	}
}
