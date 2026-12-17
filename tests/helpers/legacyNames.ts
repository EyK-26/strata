/**
 * Names of the application Strata was extracted from and of its test fixtures. Built from
 * parts so that this definition is not itself a match.
 */
const LEGACY_APP_NAME = new RegExp(
	[['hiro', 'app'].join(''), ['bun', '[-_]', 'testing'].join('')].join('|'),
	'i',
);

export { LEGACY_APP_NAME };
