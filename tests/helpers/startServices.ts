import type { ServiceDeclaration } from '#core/contracts/services';
import type { ServiceResolver } from '#core/contracts/token';
import { createApplication } from '#core/runtime/application';

/** An application of nothing but `services`, started. */
export async function startServices(
	services: readonly ServiceDeclaration[],
	overrides: readonly ServiceDeclaration[] = [],
) {
	let resolver!: ServiceResolver;

	const application = createApplication({
		overrides,
		providers: [
			{
				name: 'fixture.services',
				services,
				setup(scope) {
					resolver = scope.services;
				},
			},
		],
	});

	await application.start();

	return { application, container: resolver };
}
