import { stdin } from 'node:process';

import { safeCause } from './presentError.ts';

type InitialAdminInput = {
	email: string;
	name: string;
	password: string;
	tenantId?: number;
	localMfa?: boolean;
};

type InitialAdminOptions = {
	tenantRequired: boolean;
	provision: (
		input: InitialAdminInput,
	) => Promise<void> | Promise<{ readonly otpauth: string } | undefined>;
	/** Trusted test/embedding input; never accept password arguments or environment defaults. */
	input?: AsyncIterable<Uint8Array>;
};

async function runInitialAdminCommand(args: string[], options: InitialAdminOptions) {
	const flags = new Map<string, string>();

	let passwordStdin = false;

	let localMfa = false;

	const tokens = args.flatMap((arg) => {
		const separated = /^(--(?:email|name|tenant))=(.*)$/s.exec(arg);

		return separated ? [separated[1] ?? '', separated[2] ?? ''] : [arg];
	});

	for (let index = 0; index < tokens.length; index++) {
		const flag = tokens[index];

		if (flag === '--password-stdin' && !passwordStdin) {
			passwordStdin = true;
		} else if (flag === '--local-mfa' && !localMfa) {
			localMfa = true;
		} else if (flag === '--email' || flag === '--name' || flag === '--tenant') {
			const value = tokens[++index];

			if (!value || value.startsWith('--') || flags.has(flag)) {
				throw new Error('Initial-admin options must have one explicit value each.');
			}

			flags.set(flag, value);
		} else {
			throw new Error(
				'Use --email, --name, --password-stdin and, for tenant apps, --tenant. Local and test environments may use --local-mfa.',
			);
		}
	}

	const email = (flags.get('--email') ?? '').trim().toLowerCase();

	const name = (flags.get('--name') ?? '').trim();

	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || /[\p{C}]/u.test(email)) {
		throw new Error('A valid initial-admin email is required.');
	}

	if (!name || name.length > 200 || /[\p{C}]/u.test(name)) {
		throw new Error('A nonempty initial-admin name without control characters is required.');
	}

	const tenantRaw = flags.get('--tenant');

	const tenantId = tenantRaw === undefined ? undefined : Number(tenantRaw);

	if (options.tenantRequired) {
		if (!tenantRaw || !/^[1-9]\d*$/.test(tenantRaw) || !Number.isSafeInteger(tenantId)) {
			throw new Error('An existing positive safe-integer tenant ID is required.');
		}
	} else if (tenantRaw !== undefined) {
		throw new Error('This application does not accept a tenant option.');
	}

	if (!passwordStdin || (!options.input && stdin.isTTY)) {
		throw new Error(
			'Provide --password-stdin through a pipe; interactive terminal input is refused.',
		);
	}

	const chunks: Uint8Array[] = [];

	let size = 0;

	// Bound input before decoding and allow a single terminal CRLF.
	for await (const chunk of options.input ?? stdin) {
		size += chunk.byteLength;

		if (size > 258) {
			throw new Error('Initial-admin password exceeds the supported byte limit.');
		}

		chunks.push(chunk);
	}

	const bytes = new Uint8Array(size);

	let offset = 0;

	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}

	let password: string;

	try {
		password = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
			.decode(bytes)
			.replace(/\r?\n$/, '');
	} catch {
		throw new Error('Initial-admin password must be valid UTF-8.');
	}

	if (
		password.trim() === '' ||
		[...password].length < 16 ||
		new TextEncoder().encode(password).byteLength > 256 ||
		/[\p{C}]/u.test(password) ||
		password === 'StrataDemo!ChangeMe'
	) {
		throw new Error(
			'Use a unique password of at least 16 Unicode code points and at most 256 UTF-8 bytes, including a non-whitespace character. Control characters and demo defaults are disallowed.',
		);
	}

	try {
		return await options.provision({
			email,
			name,
			password,
			tenantId,
			...(localMfa ? { localMfa } : {}),
		});
	} catch (error) {
		const { initialAdminRefusalMessage } = await import('@getstrata/bootstrap/application');

		const refusal = initialAdminRefusalMessage(error);

		if (refusal) {
			throw new Error(refusal);
		}

		// Drivers/observers can include bound values in errors. Never forward credential-bearing causes.
		throw new Error(
			'Initial-admin provisioning failed. Check schema, tenant, existing admins/accounts and the one-time claim; no account is promoted or overwritten.',
			{ cause: safeCause(error) },
		);
	}
}

export type { InitialAdminInput, InitialAdminOptions };
export { runInitialAdminCommand };
