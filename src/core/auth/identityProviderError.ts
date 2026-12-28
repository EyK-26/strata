/** Which part of a sign-in provider's answer was refused: what the security event says to check. */
export type IdentityProviderReason =
	'request-correlation' | 'provider-signature' | 'provider-profile' | 'provider-claims';

export class IdentityProviderError extends Error {
	override readonly name = 'IdentityProviderError';

	constructor(
		readonly reason: IdentityProviderReason,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}
