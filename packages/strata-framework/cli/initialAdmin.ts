import { stdin } from 'node:process';

import { safeCause } from './presentError.ts';

type InitialAdminInput = {
	email: string;
	name: string;
	password: string;
	workspaceId?: number;
	localMfa?: boolean;
};

type InitialAdminOptions = {
	workspaceRequired: boolean;
	provision: (
		input: InitialAdminInput,
	) => Promise<void> | Promise<{ readonly otpauth: string } | undefined>;
	/** Trusted test/embedding input; never accept password arguments or environment defaults. */
	input?: AsyncIterable<Uint8Array>;
};

/** The options of `auth:provision-admin`; the password is read from standard input alone. */
type InitialAdminArguments = {
	readonly email: string;
	readonly name: string;
	readonly workspace?: string | undefined;
	readonly localMfa?: boolean;
};

async function runInitialAdminCommand(args: InitialAdminArguments, options: InitialAdminOptions) {
	const email = args.email.trim().toLowerCase();

	const name = args.name.trim();

	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || /[\p{C}]/u.test(email)) {
		throw new Error('A valid initial-admin email is required.');
	}

	if (!name || name.length > 200 || /[\p{C}]/u.test(name)) {
		throw new Error('A nonempty initial-admin name without control characters is required.');
	}

	const workspaceId = args.workspace === undefined ? undefined : Number(args.workspace);

	if (options.workspaceRequired) {
		if (
			!args.workspace ||
			!/^[1-9]\d*$/.test(args.workspace) ||
			!Number.isSafeInteger(workspaceId)
		) {
			throw new Error('An existing positive safe-integer workspace ID is required.');
		}
	} else if (args.workspace !== undefined) {
		throw new Error('This application does not accept a workspace option.');
	}

	if (!options.input && stdin.isTTY) {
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
			workspaceId,
			...(args.localMfa ? { localMfa: true } : {}),
		});
	} catch (error) {
		const { initialAdminRefusalMessage } = await import('#bootstrap/application');

		const refusal = initialAdminRefusalMessage(error);

		if (refusal) {
			throw new Error(refusal);
		}

		// Drivers/observers can include bound values in errors. Never forward credential-bearing causes.
		throw new Error(
			'Initial-admin provisioning failed. Check schema, workspace, existing admins/accounts and the one-time claim; no account is promoted or overwritten.',
			{ cause: safeCause(error) },
		);
	}
}

export type { InitialAdminArguments, InitialAdminInput };
export { runInitialAdminCommand };
