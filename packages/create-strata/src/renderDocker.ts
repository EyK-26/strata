import { SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import { appDatabaseName, GENERATED_POSTGRES_SUPERUSER_PASSWORD } from './databaseDefaults.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

/** A Docker repository name: lowercase letters and digits joined by single hyphens. */
function dockerImageName(projectName: string): string {
	const name = projectName
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

	return name === '' ? 'app' : name;
}

/** Real dependency readiness, bounded by the generated Compose wait command. */
function renderServiceHealthcheck(test: string[]): string {
	return `    healthcheck:
      test: ${JSON.stringify(test)}
      interval: 2s
      timeout: 3s
      retries: 60
      start_period: 5s`;
}

/** The single role script: Compose runs it on a fresh volume, and it reruns safely by hand. */
const POSTGRES_ROLE_SCRIPT = 'db/ensure-postgres-app-role.sql';

function renderDockerCompose(projectName: string, plan: StarterFeaturePlan): string | null {
	const selected = plan.services.docker;

	if (selected.length === 0) {
		return null;
	}

	const selectedSet = new Set(selected);

	const services: string[] = [];

	const image = `${dockerImageName(projectName)}:local`;

	if (selectedSet.has('postgres')) {
		const database = appDatabaseName(projectName);

		services.push(`  postgres:
    image: postgres:19.0
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: "\${POSTGRES_PASSWORD:-${GENERATED_POSTGRES_SUPERUSER_PASSWORD}}"
      POSTGRES_DB: ${database}
${renderServiceHealthcheck(['CMD-SHELL', 'PGPASSWORD="$$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U "$$POSTGRES_USER" -d "$$POSTGRES_DB" -tAc "SELECT 1" >/dev/null'])}
    ports:
      # Localhost only. Do not publish this port on a production host.
      - "127.0.0.1:\${POSTGRES_PORT:-5432}:5432"
    volumes:
      - pgdata:/var/lib/postgresql
      - ./${POSTGRES_ROLE_SCRIPT}:/docker-entrypoint-initdb.d/01-strata-app-role.sql:ro`);
	}

	if (selectedSet.has('adminer')) {
		services.push(`  adminer:
    image: adminer:5.4.2
    profiles:
      - debug
    environment:
      ADMINER_DEFAULT_SERVER: postgres
    depends_on:
      postgres:
        condition: service_healthy
${renderServiceHealthcheck(['CMD', 'php', '-r', "exit(@file_get_contents('http://127.0.0.1:8080/') === false ? 1 : 0);"])}
    ports:
      - "127.0.0.1:\${ADMINER_PORT:-8080}:8080"`);
	}

	if (selectedSet.has('redis')) {
		services.push(`  redis:
    image: redis:8.12-alpine
    environment:
      REDIS_PASSWORD: "\${REDIS_PASSWORD:-dev-redis-change-me}"
${renderServiceHealthcheck(['CMD-SHELL', 'REDISCLI_AUTH="$$REDIS_PASSWORD" redis-cli --no-auth-warning ping | grep -qx PONG'])}
    command: ["redis-server", "--requirepass", "\${REDIS_PASSWORD:-dev-redis-change-me}"]
    volumes:
      - redisdata:/data
    ports:
      - "127.0.0.1:\${REDIS_PORT:-6379}:6379"

  # For \`bun test\` only, through TEST_REDIS_URL: it keeps nothing.
  redis-test:
    image: redis:8.12-alpine
${renderServiceHealthcheck(['CMD', 'redis-cli', 'ping'])}
    command: ["redis-server", "--save", "", "--appendonly", "no"]
    ports:
      - "127.0.0.1:\${TEST_REDIS_PORT:-6380}:6379"`);
	}

	if (selectedSet.has('mailpit')) {
		services.push(`  mailpit:
    image: axllent/mailpit:v1.35.1
${renderServiceHealthcheck(['CMD', '/mailpit', 'readyz'])}
    ports:
      - "127.0.0.1:\${MAILPIT_SMTP_PORT:-1025}:1025"
      - "127.0.0.1:\${MAILPIT_UI_PORT:-8025}:8025"`);
	}

	if (selectedSet.has('postgres')) {
		const dependencies = ['postgres', ...(selectedSet.has('redis') ? ['redis'] : [])]
			.map((name) => `      ${name}:\n        condition: service_healthy`)
			.join('\n');

		services.push(`  # The production image against these services (README "Deploy"). Inside this
  # network the hosts are postgres${selectedSet.has('redis') ? ' and redis' : ''}, not localhost.
  migrate:
    profiles:
      - prod
    build: .
    image: ${image}
    env_file:
      - .env.production
      - .env.migrate
    command: ["bun", "./node_modules/.bin/strata", "migrate"]
    depends_on:
${dependencies}

  app:
    profiles:
      - prod
    build: .
    image: ${image}
    env_file:
      - .env.production
    stop_grace_period: 35s
${renderServiceHealthcheck(['CMD', 'bun', '-e', "fetch('http://127.0.0.1:' + process.env.PORT + '/ready').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"])}
    depends_on:
${dependencies}
    ports:
      - "127.0.0.1:\${APP_PORT:-3000}:3000"`);

		for (const [service, command] of [
			...(plan.decisions.redisQueue ? [['queue', 'queue:work']] : []),
			['outbox', 'outbox:work'],
		]) {
			services.push(`  ${service}:
    profiles:
      - prod
    image: ${image}
    env_file:
      - .env.production
    command: ["bun", "./node_modules/.bin/strata", "${command}"]
    stop_grace_period: 35s
    depends_on:
${dependencies}`);
		}
	}

	const volumes: string[] = [];

	if (selectedSet.has('postgres')) {
		volumes.push('  pgdata:');
	}

	if (selectedSet.has('redis')) {
		volumes.push('  redisdata:');
	}

	return `services:
${services.join('\n\n')}
${volumes.length > 0 ? `\nvolumes:\n${volumes.join('\n')}\n` : ''}`;
}

function renderDockerfile(serverViews: boolean): string {
	const lines = [
		'# Production image. Build once, run with env from your platform; see README "Deploy".',
		`FROM oven/bun:${SUPPORTED_BUN_VERSION} AS deps`,
		'WORKDIR /app',
		'COPY package.json bun.lock ./',
		'RUN --mount=type=secret,id=proxy_ca \\\n    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \\\n    bun install --frozen-lockfile --production',
		'',
	];

	lines.push(
		`FROM oven/bun:${SUPPORTED_BUN_VERSION}-slim AS runtime`,
		'WORKDIR /app',
		'ENV APP_ENV=production',
		'ENV PORT=3000',
		'COPY --from=deps /app/node_modules ./node_modules',
		'COPY . .',
		// Production serves the scripts of the pages that hydrate from this build.
		...(serverViews ? ['RUN bun ./node_modules/.bin/strata build'] : []),
	);

	lines.push(
		'# Source stays root-owned; files saved under a restrictive umask become readable by bun.',
		'RUN find . -path ./node_modules -prune -o \\( -type d ! -perm -0555 -o -type f ! -perm -0444 \\) -exec chmod a+rX {} + \\\n    && mkdir -p storage && chown bun:bun storage',
		'USER bun',
		'EXPOSE 3000',
	);

	lines.push('CMD ["bun", "./node_modules/.bin/strata", "start"]');

	return `${lines.join('\n')}\n`;
}

function renderDockerignore(): string {
	const lines = [
		'.git',
		'node_modules',
		'.env',
		'.env.*',
		'!.env.example',
		'coverage',
		'storage',
		'logs',
		'tests',
		'docker',
		'.strata',
		'dist',
		'docker-compose.yml',
	];

	return `${lines.join('\n')}\n`;
}

export {
	dockerImageName,
	POSTGRES_ROLE_SCRIPT,
	renderDockerCompose,
	renderDockerfile,
	renderDockerignore,
};
