/** Checked against source and packed packages; never executed. */
import { defineApplication } from '@getstrata/framework/application';

export function definitionContracts(): void {
	defineApplication({ name: 'contract', workspaces: { publicHost: async () => 1 } });
	// @ts-expect-error A public host lookup answers a workspace id or null.
	defineApplication({ name: 'contract', workspaces: { publicHost: async () => 'one' } });
	defineApplication({ name: 'contract', workspaces: true });
	defineApplication({ name: 'contract', workspaces: false });
	// @ts-expect-error "workspaces" is true, false or its options.
	defineApplication({ name: 'contract', workspaces: 'subdomains' });
}
