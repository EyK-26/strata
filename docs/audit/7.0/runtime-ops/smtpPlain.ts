// Proof: the SMTP driver has no STARTTLS. With the defaults (port 587, MAIL_SECURE=false)
// it sends AUTH LOGIN credentials in cleartext, and a server that requires STARTTLS
// (as port-587 submission servers do) rejects every send.
import { resolveSmtpConfig, SmtpMailDriver } from '/home/user/strata/src/core/mail/mailer.ts';

function fakeServer(requireTls: boolean) {
	const seen: string[] = [];
	const server = Bun.listen({
		hostname: '127.0.0.1', port: 0,
		socket: {
			open(s) { s.write('220 fake ESMTP\r\n'); },
			data(s, chunk) {
				for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
					seen.push(line);
					if (line.startsWith('EHLO')) s.write(`250-fake\r\n${requireTls ? '250-STARTTLS\r\n' : ''}250 AUTH LOGIN\r\n`);
					else if (line === 'AUTH LOGIN') s.write(requireTls ? '530 5.7.0 Must issue a STARTTLS command first\r\n' : '334 VXNlcm5hbWU6\r\n');
					else if (seen.at(-2) === 'AUTH LOGIN') s.write('334 UGFzc3dvcmQ6\r\n');
					else if (seen.at(-3) === 'AUTH LOGIN') s.write('235 ok\r\n');
					else if (line.startsWith('MAIL') || line.startsWith('RCPT')) s.write('250 ok\r\n');
					else if (line === 'DATA') s.write('354 go\r\n');
					else if (line === '.') s.write('250 queued\r\n');
				}
			},
		},
	});
	return { server, seen };
}
for (const requireTls of [false, true]) {
	const { server, seen } = fakeServer(requireTls);
	const config = resolveSmtpConfig({
		MAIL_DRIVER: 'smtp', MAIL_HOST: '127.0.0.1', MAIL_PORT: String(server.port), MAIL_FROM: 'app@example.com',
		MAIL_USERNAME: 'apikey', MAIL_PASSWORD: 'S3cr3t-Pa55',
	});
	const outcome = await new SmtpMailDriver(config)
		.send({ to: 'user@example.com', subject: 'Reset', body: 'hi' })
		.then(() => 'sent', (e) => `failed: ${e.message}`);
	const auth = seen.slice(seen.indexOf('AUTH LOGIN') + 1, seen.indexOf('AUTH LOGIN') + 3).map((l) => Buffer.from(l, 'base64').toString());
	console.log(`server requires STARTTLS=${requireTls} secure=${config.secure} -> ${outcome}; credentials seen on the wire: ${JSON.stringify(auth)}`);
	server.stop(true);
}
