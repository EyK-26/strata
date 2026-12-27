/** Checked against source and packed packages; never executed. */
import {
	type ApplicationDefinition,
	bootApplication,
	defineApplication,
} from '@getstrata/framework/application';
import { useApplication } from '@getstrata/framework/testing';

export function namedDefinitionContracts(): void {
	const app: ApplicationDefinition = defineApplication({ name: 'contract' });

	void bootApplication(app);
	useApplication({ app });
}
