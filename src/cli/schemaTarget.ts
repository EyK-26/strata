import { isProductionEnv } from '#core/runtime/appEnv';

function assertFixtureSchema(): void {
	if ((process.env.STRATA_SCHEMA ?? '').trim().toLowerCase() !== 'fixture') {
		throw new Error(
			"The repository CLI only manages framework test fixtures. Set STRATA_SCHEMA=fixture; run an app's strata CLI from its own directory.",
		);
	}

	if (isProductionEnv()) {
		throw new Error(
			'Framework fixture commands are disabled outside development/test environments.',
		);
	}
}

export { assertFixtureSchema };
