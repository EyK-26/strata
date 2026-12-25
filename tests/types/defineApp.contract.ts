/** Checked against source and packed packages; never executed. */
import { defineApplication } from '@getstrata/bootstrap/application';

export function definitionContracts(): void {
	defineApplication({ name: 'contract', tenants: { publicHost: async () => 1 } });
	// @ts-expect-error A public host lookup answers a workspace id or null.
	defineApplication({ name: 'contract', tenants: { publicHost: async () => 'one' } });
	// @ts-expect-error "tenancy" is "rls" or left out.
	defineApplication({ name: 'contract', tenancy: 'none' });
}
