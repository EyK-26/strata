/** Whether a file already binds what a printed line would import: a second import won't compile. */
import { readFileSync } from 'node:fs';

function isImported(file: string, name: string): boolean {
	const word = `(?<![\\w$])${name}(?![\\w$]|\\s+as\\s)`;

	return new RegExp(
		`^import\\s+(?:type\\s+)?(?:${word}|(?:[\\w$]+\\s*,\\s*)?\\{[^}]*${word}[^}]*\\}\\s*from)`,
		'm',
	).test(readFileSync(file, 'utf8'));
}

export { isImported };
