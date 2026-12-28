/** A script is run by digest, and by its text when the server does not hold it. */
export function isScriptCommand(command: string | undefined): boolean {
	return /^EVAL(SHA)?(_RO)?$/.test(command ?? '');
}

/** Whether the command runs this script. */
export function runsScript([name, argument]: readonly string[], script: string): boolean {
	return (
		isScriptCommand(name) &&
		(argument === script || argument === new Bun.CryptoHasher('sha1').update(script).digest('hex'))
	);
}
