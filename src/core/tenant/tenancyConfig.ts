type TenancyDriver = 'rls' | 'none';

const TENANCY_DRIVERS: readonly TenancyDriver[] = ['rls', 'none'];

/** Unset means rls (the Postgres example). Anything else must be an exact driver name. */
function readTenancyDriver(env: Record<string, string | undefined>): TenancyDriver {
	const raw = env.TENANCY_DRIVER?.trim();

	if (raw === undefined || raw === '') {
		return 'rls';
	}

	const driver = TENANCY_DRIVERS.find((candidate) => candidate === raw);

	if (driver) {
		return driver;
	}

	throw new Error(
		`TENANCY_DRIVER must be one of ${TENANCY_DRIVERS.join(', ')}; received "${raw}".`,
	);
}

/** Whether row-level security keeps the workspaces apart. */
function isRlsTenancy(env: Record<string, string | undefined>): boolean {
	return readTenancyDriver(env) === 'rls';
}

export type { TenancyDriver };
export { isRlsTenancy, readTenancyDriver };
