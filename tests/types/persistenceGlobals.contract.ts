/** The live-role check takes explicit inputs. */

import { assertRlsLiveDatabaseRole } from '@getstrata/bootstrap/secretsGuard';

export function liveRoleCheckTypeSurface(): void {
	// @ts-expect-error explicit environment and selected inspector are required
	assertRlsLiveDatabaseRole();
	// @ts-expect-error applicable caller cannot omit inspector in typed code
	assertRlsLiveDatabaseRole({ TENANCY_DRIVER: 'rls' });
}
