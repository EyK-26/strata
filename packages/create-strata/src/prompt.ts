import { createInterface } from 'node:readline/promises';
import tty from 'node:tty';

import {
	applyFlagOverrides,
	dockerFlagsProvided,
	layersFromFlags,
	type ParsedFlags,
} from './parseArgs.ts';
import {
	hasRawMode,
	promptConfirm,
	promptMultiSelect,
	promptSelect,
	resolveSelectIo,
	type SelectIo,
} from './selectPrompt.ts';
import {
	DOCKER_SERVICE_LABELS,
	dockerLayerForNeeded,
	emptyDockerServices,
	extraApplies,
	neededDockerServices,
	type StarterLayers,
} from './types.ts';

interface Prompter {
	question(message: string, defaultValue?: string): Promise<string>;
	confirm(message: string, defaultValue?: boolean): Promise<boolean>;
	select<T extends string>(
		message: string,
		choices: Array<{ value: T; label: string }>,
		defaultValue: T,
	): Promise<T>;
	multiSelect<T extends string>(
		message: string,
		choices: Array<{ value: T; label: string; enabled: boolean }>,
	): Promise<T[]>;
	close(): void;
}

const EXTRA_CHOICES = [
	{ value: 'scim', label: 'scim: /Users adapter' },
	{ value: 'metrics', label: 'metrics: Prometheus token' },
	{ value: 'oauthGithub', label: 'oauth-github: GitHub cookie login at /auth/github' },
	{ value: 'oidc', label: 'oidc: OIDC cookie login at /auth/oidc (PKCE cookie)' },
	{ value: 'saml', label: 'saml: SAML cookie login at /auth/saml (HTTPS outside loopback)' },
	{ value: 'billing', label: 'billing: Stripe subscriptions + GET /api/v1/billing/subscription' },
	{ value: 'webhooks', label: 'webhooks: outbound event delivery (webhook.dispatch)' },
] as const;

type ExtraKey = (typeof EXTRA_CHOICES)[number]['value'];

function isInteractive(flags: ParsedFlags): boolean {
	if (flags.yes || flags.noInteractive) {
		return false;
	}

	return Boolean((process.stdin.isTTY && process.stdout.isTTY) || (tty.isatty(0) && tty.isatty(1)));
}

function createReadlinePrompter(io?: SelectIo): Prompter {
	const stdio = () => resolveSelectIo(io);

	async function askLine(message: string): Promise<string> {
		const current = stdio();

		const rl = createInterface({ input: current.input, output: current.output });

		try {
			return (await rl.question(message)).trim();
		} finally {
			rl.close();
		}
	}

	return {
		async question(message, defaultValue) {
			const suffix = defaultValue ? ` [${defaultValue}]` : '';

			const answer = await askLine(`${message}${suffix}: `);

			return answer || defaultValue || '';
		},
		async confirm(message, defaultValue = false) {
			const current = stdio();

			if (hasRawMode(current.input)) {
				return promptConfirm(message, defaultValue, current);
			}

			const hint = defaultValue ? 'Y/n' : 'y/N';

			const answer = (await askLine(`${message} (${hint}): `)).toLowerCase();

			if (!answer) {
				return defaultValue;
			}

			return answer === 'y' || answer === 'yes';
		},
		async select(message, choices, defaultValue) {
			const current = stdio();

			if (hasRawMode(current.input)) {
				return promptSelect(message, choices, defaultValue, current);
			}

			current.output.write(`${message}\n`);
			for (const [index, choice] of choices.entries()) {
				const marker = choice.value === defaultValue ? '*' : ' ';

				current.output.write(`  ${index + 1}) ${marker} ${choice.label}\n`);
			}

			const defaultIndex = choices.findIndex((choice) => choice.value === defaultValue) + 1;

			const answer = await askLine(`Choose [${defaultIndex}]: `);

			if (!answer) {
				return defaultValue;
			}

			const asNumber = Number.parseInt(answer, 10);

			if (Number.isInteger(asNumber) && asNumber >= 1 && asNumber <= choices.length) {
				const selected = choices[asNumber - 1];

				return selected?.value ?? defaultValue;
			}

			const match = choices.find((choice) => choice.value === answer || choice.label === answer);

			return match?.value ?? defaultValue;
		},
		async multiSelect(message, choices) {
			const current = stdio();

			if (hasRawMode(current.input)) {
				return promptMultiSelect(message, choices, current);
			}

			const enabled = new Set(
				choices.filter((choice) => choice.enabled).map((choice) => choice.value),
			);

			current.output.write(`${message} (yes/no each)\n`);
			for (const choice of choices) {
				const hint = enabled.has(choice.value) ? 'Y/n' : 'y/N';

				const answer = (await askLine(`  ${choice.label} (${hint}): `)).toLowerCase();

				if (!answer) {
					continue;
				}

				if (answer === 'y' || answer === 'yes') {
					enabled.add(choice.value);
				} else if (answer === 'n' || answer === 'no') {
					enabled.delete(choice.value);
				}
			}

			return [...enabled];
		},
		close() {
			return;
		},
	};
}

function extrasStillToAsk(
	layers: StarterLayers,
	flags: ParsedFlags,
): Array<(typeof EXTRA_CHOICES)[number]> {
	return EXTRA_CHOICES.filter((choice) => {
		if (flags.extras[choice.value] !== undefined) {
			return false;
		}

		return extraApplies(choice.value, layers.auth, layers.frontend);
	});
}

async function promptExtras(
	prompter: Prompter,
	extras: StarterLayers['extras'],
	layers: StarterLayers,
	flags: ParsedFlags,
): Promise<StarterLayers['extras']> {
	const choices = extrasStillToAsk(layers, flags);

	if (choices.length === 0) {
		return extras;
	}

	const picked = new Set(
		await prompter.multiSelect(
			'Extras',
			choices.map((choice) => ({
				value: choice.value,
				label: choice.label,
				enabled: extras[choice.value] ?? false,
			})),
		),
	);

	const next = { ...extras };

	for (const choice of choices) {
		next[choice.value] = picked.has(choice.value);
	}

	for (const choice of EXTRA_CHOICES) {
		if (
			!extraApplies(choice.value, layers.auth, layers.frontend) &&
			flags.extras[choice.value] === undefined
		) {
			next[choice.value] = false;
		}
	}

	return next;
}

async function promptLayers(flags: ParsedFlags, prompter: Prompter): Promise<StarterLayers> {
	const frontend =
		flags.frontend ??
		(await prompter.select<StarterLayers['frontend']>(
			'Frontend',
			[
				{ value: 'react', label: 'react: server-rendered React with browser sessions' },
				{ value: 'api', label: 'api: JSON only with bearer tokens' },
			],
			'react',
		));

	const apiTokens =
		flags.apiTokens ??
		(frontend === 'react' && (await prompter.confirm('Add external API tokens?', false)));

	const layers = layersFromFlags({
		...flags,
		frontend,
		apiTokens,
		extras: {},
		docker: undefined,
		dockerServices: undefined,
	});

	// A layer given as a flag is decided; asking would only offer an answer the flag overrides.
	if (flags.tenancy === undefined) {
		layers.tenancy = await prompter.select(
			'Tenancy',
			[
				{ value: 'none', label: 'none: no tenant table' },
				{ value: 'rls', label: 'rls: Postgres row-level security plus a tenant table' },
			],
			layers.tenancy,
		);
	}

	if (flags.cache === undefined) {
		layers.cache = await prompter.select(
			'Cache',
			[
				{ value: 'array', label: 'array: in-process' },
				{ value: 'redis', label: 'redis' },
			],
			layers.cache,
		);
	}

	if (flags.queue === undefined) {
		layers.queue = await prompter.select(
			'Queue',
			[
				{ value: 'sync', label: 'sync: run jobs inline' },
				{ value: 'redis', label: 'redis: background worker' },
			],
			layers.queue,
		);
	}

	if (flags.mail === undefined) {
		layers.mail = await prompter.select(
			'Mail',
			[
				{ value: 'log', label: 'log: print messages' },
				{ value: 'smtp', label: 'smtp' },
			],
			layers.mail,
		);
	}

	layers.extras = await promptExtras(prompter, layers.extras, layers, flags);

	if (!dockerFlagsProvided(flags)) {
		layers.docker = await promptDockerLayer(prompter, layers);
	}

	layers.registration =
		flags.registration ?? (await prompter.confirm('Allow public registration?', false));

	if (
		flags.passkeys ??
		(await prompter.confirm('Offer passkeys (WebAuthn) alongside passwords?', false))
	) {
		layers.passkeys = true;
	}

	return applyFlagOverrides(layers, flags);
}

async function promptDockerLayer(
	prompter: Prompter,
	layers: StarterLayers,
): Promise<StarterLayers['docker']> {
	const needed = neededDockerServices(layers);

	if (needed.length === 0) {
		return dockerLayerForNeeded(layers, false);
	}

	const labels = needed.map((name) => DOCKER_SERVICE_LABELS[name]).join(', ');

	const mode = await prompter.select(
		`How should supporting tools run (${labels})?`,
		[
			{ value: 'local', label: 'local: installs already on this machine' },
			{ value: 'docker', label: 'docker: Compose for all of them' },
			{ value: 'mix', label: 'mix: pick Docker Compose vs local per tool' },
		],
		'docker',
	);

	if (mode === 'local') {
		return dockerLayerForNeeded(layers, false);
	}

	const services =
		mode === 'docker' ? dockerLayerForNeeded(layers, true).services : emptyDockerServices();

	if (mode === 'mix') {
		for (const name of needed) {
			services[name] = await prompter.confirm(
				`Docker Compose for ${DOCKER_SERVICE_LABELS[name]}?`,
				true,
			);
		}
	}

	if (services.postgres) {
		// Adminer is an explicit choice, as with --docker-services.
		services.adminer = await prompter.confirm(
			`Docker Compose for ${DOCKER_SERVICE_LABELS.adminer}?`,
			false,
		);
	}

	const selected = needed.filter((name) => services[name]);

	if (services.adminer) {
		selected.push('adminer');
	}

	return {
		enabled: selected.length > 0,
		services,
	};
}

async function resolveStarterPlan(
	flags: ParsedFlags,
	injected?: Prompter,
): Promise<{ projectName: string; layers: StarterLayers }> {
	if (flags.yes || flags.noInteractive) {
		return {
			projectName: flags.projectName ?? 'strata-app',
			layers: layersFromFlags(flags),
		};
	}

	if (!injected && !isInteractive(flags)) {
		throw new Error(
			'The wizard requires a terminal. Pass --yes to generate an app with the selected flags and defaults.',
		);
	}

	const prompter = injected ?? createReadlinePrompter();

	try {
		const projectName =
			flags.projectName || (await prompter.question('Project name', 'strata-app')) || 'strata-app';

		const layers = await promptLayers({ ...flags, projectName }, prompter);

		return { projectName, layers };
	} finally {
		if (!injected) {
			prompter.close();
		}
	}
}

export type { ExtraKey, Prompter };
export { createReadlinePrompter, promptLayers, resolveStarterPlan };
