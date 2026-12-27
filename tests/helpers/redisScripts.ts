/** A script is run by digest, and by its text when the server does not hold it. */
export function isScriptCommand(command: string | undefined): boolean {
	return /^EVAL(SHA)?(_RO)?$/.test(command ?? '');
}

/** Whether the first argument of a script command names this script. */
export function namesScript(argument: string | undefined, script: string): boolean {
	return (
		argument === script || argument === new Bun.CryptoHasher('sha1').update(script).digest('hex')
	);
}
