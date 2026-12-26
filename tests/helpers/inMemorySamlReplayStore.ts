import type { SamlAssertionReplayStore } from '#core/auth/saml/samlAssertionReplay';

/** Refuses a repeated assertion id, for provider tests that have no database. */
export class InMemorySamlAssertionReplayStore implements SamlAssertionReplayStore {
	private readonly seen = new Set<string>();

	async consume(assertionId: string): Promise<void> {
		if (this.seen.has(assertionId)) {
			throw new Error('SAML assertion replay detected.');
		}

		this.seen.add(assertionId);
	}
}
