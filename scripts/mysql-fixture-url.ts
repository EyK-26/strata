import assert from 'node:assert/strict';

export function mysqlFixtureUrl(value: string, ca: string): string {
	assert.ok(ca.startsWith('-----BEGIN CERTIFICATE-----'), 'MySQL fixture CA is missing');
	const url = new URL(value);

	url.searchParams.set('ssl', JSON.stringify({ ca, rejectUnauthorized: true }));

	return url.href;
}

if (import.meta.main) {
	const url = process.argv[2];

	assert.ok(url, 'MySQL fixture URL is required');
	console.log(mysqlFixtureUrl(url, await Bun.stdin.text()));
}
