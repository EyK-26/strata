import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A short-lived certificate for loopback SMTP fixtures; no live provider is contacted. */
async function createSmtpCertificate() {
	const directory = await mkdtemp(join(tmpdir(), 'strata-smtp-tls-'));

	const key = join(directory, 'key.pem');

	const cert = join(directory, 'cert.pem');

	try {
		const generated = Bun.spawn(
			[
				'openssl',
				'req',
				'-x509',
				'-newkey',
				'rsa:2048',
				'-nodes',
				'-keyout',
				key,
				'-out',
				cert,
				'-subj',
				'/CN=localhost',
				'-addext',
				'subjectAltName=DNS:localhost',
				'-days',
				'1',
			],
			{ stdout: 'ignore', stderr: 'ignore' },
		);

		if ((await generated.exited) !== 0) {
			throw new Error('Could not generate the synthetic SMTP certificate.');
		}

		return {
			key: Bun.file(key),
			cert: Bun.file(cert),
			close: () => rm(directory, { recursive: true, force: true }),
		};
	} catch (error) {
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
}

export { createSmtpCertificate };
