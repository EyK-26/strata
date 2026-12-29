/** Text as PostgreSQL can hold it: U+FFFD stands for a NUL and for half a surrogate pair. */
function storableText(text: string): string {
	return text.toWellFormed().replaceAll('\0', '\uFFFD');
}

export { storableText };
