import { appDatabaseName, GENERATED_POSTGRES_SUPERUSER_PASSWORD } from './databaseDefaults.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { DOCKER_SERVICE_LABELS, type DockerServiceName } from './types.ts';

function localEnvVars(services: DockerServiceName[]): string[] {
	const vars: string[] = [];

	for (const name of services) {
		if (name === 'postgres') {
			vars.push('DATABASE_URL');
		} else if (name === 'redis') {
			vars.push('REDIS_URL');
		} else if (name === 'mailpit') {
			vars.push('MAIL_HOST');
		}
	}

	return [...new Set(vars)];
}

function renderSupportingToolsReadme(projectName: string, plan: StarterFeaturePlan): string {
	const needed = plan.services.required;

	if (needed.length === 0) {
		return '';
	}

	const dockerOn = plan.services.docker;

	const dockerSet = new Set(dockerOn);

	const localOn = needed.filter((name) => !dockerSet.has(name));

	const lines = ['## Supporting tools', ''];

	if (dockerOn.length > 0) {
		const names = dockerOn.map((name) => DOCKER_SERVICE_LABELS[name]).join(', ');

		lines.push(
			`Docker Compose includes ${names}.`,
			'',
			'```bash',
			plan.decisions.composeUpCommand,
			'```',
			'',
			'Wait for this command to succeed before migrating. It waits up to 180 seconds for selected services to be healthy; inspect `docker compose ps` and `docker compose logs` if it fails. Increasing `--wait-timeout` can accommodate a slow first initialization. These checks do not run application migrations.',
			'',
		);

		if (dockerSet.has('adminer')) {
			lines.push(
				`Adminer: http://localhost:8080 (PostgreSQL, server \`postgres\`, username \`postgres\`, password \`${GENERATED_POSTGRES_SUPERUSER_PASSWORD}\`, database \`${appDatabaseName(projectName)}\`).`,
				'',
				'Adminer is optional development tooling in the `debug` profile; plain `docker compose up -d` does not start Adminer. Use the profile command above to start it with the database.',
				'',
			);

			lines.push(
				'Adminer uses the Compose `postgres` superuser, which skips FORCE RLS. Application traffic should use `strata_app`.',
				'',
			);
		}
	}

	if (localOn.length > 0) {
		const names = localOn.map((name) => DOCKER_SERVICE_LABELS[name]).join(', ');

		const envVars = localEnvVars(localOn)
			.map((name) => `\`${name}\``)
			.join(', ');

		lines.push(
			`Use local installs for ${names}. Point ${envVars} in \`.env\` at services on this machine.`,
			'',
		);
	}

	return `${lines.join('\n')}\n`;
}

export { renderSupportingToolsReadme };
