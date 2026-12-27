const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');

await using view = new Bun.WebView({
	width: 800,
	height: 600,
	backend: process.platform === 'darwin' ? 'webkit' : 'chrome',
});

await view.navigate(`${BASE_URL}/health`);

const text = String(
	await view.evaluate('document.body?.innerText ?? document.documentElement?.innerText ?? ""'),
);

if (!text.toLowerCase().includes('ok')) {
	throw new Error(
		`WebView smoke failed: /health did not contain "ok" (got: ${text.slice(0, 120)})`,
	);
}

console.log(`WebView smoke passed against ${BASE_URL}/health`);

export {};
