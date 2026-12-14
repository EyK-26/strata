import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import { hashPassword } from '@getstrata/core/auth/password';
import { transformImageContents } from '@getstrata/core/media/imageTransform';
import {
	createS3Client,
	LocalStorageDriver,
	S3StorageDriver,
} from '@getstrata/core/storage/storage';
import { RedisClient, SQL } from 'bun';

import { staticFileResponse } from '../src/bootstrap/web/staticFileResponse';
import { postgresUrlOptions } from '../src/core/database/postgresNative';
import { parseMultipartUploadStream } from '../src/core/http/streamingUpload';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

const runs = Number(process.argv[2] ?? 20);

assert.ok(Number.isInteger(runs) && runs > 0 && runs <= 100);

function stats(samples: number[]) {
	const sorted = samples.toSorted((a, b) => a - b);

	function percentile(fraction: number) {
		const value = sorted[Math.ceil(fraction * sorted.length) - 1];

		assert.ok(value !== undefined);

		return Number(value.toFixed(3));
	}

	return { median: percentile(0.5), p95: percentile(0.95) };
}

const measurements: Record<string, unknown> = {};

async function measure(name: string, work: () => Promise<unknown>, operations = 1) {
	await work();
	Bun.gc(true);
	const initial = process.memoryUsage().rss;

	let peak = initial;

	const sample = () => {
		peak = Math.max(peak, process.memoryUsage().rss);
	};

	const timer = setInterval(sample, 2);

	const times: number[] = [];

	const cpu = process.cpuUsage();

	try {
		for (let i = 0; i < runs; i++) {
			const start = performance.now();

			await work();
			times.push(performance.now() - start);
			sample();
		}

		const used = process.cpuUsage(cpu);

		measurements[name] = {
			batchMs: stats(times),
			opsPerBatch: operations,
			opsPerSecond: Math.round((operations * runs * 1000) / times.reduce((a, b) => a + b)),
			cpuMs: (used.user + used.system) / 1000,
			rssBytes: initial,
			peakGrowthBytes: peak - initial,
		};
	} finally {
		clearInterval(timer);
	}
}

async function generated() {
	const fixture = await createGeneratedSecurityApp(
		'none',
		['--auth=cookie', '--no-saml', '--no-scim', '--no-metrics', '--no-docker'],
		{ runtimeRole: 'dedicated' },
	);

	try {
		const env = {
			PATH: process.env.PATH,
			APP_ENV: 'local',
			APP_NAME: 'Benchmark',
			APP_URL: 'http://127.0.0.1',
			TENANCY_DRIVER: 'none',
			FRONTEND_MODE: 'react',
			DATABASE_URL: fixture.runtimeUrl,
			APP_DATABASE_URL: fixture.runtimeUrl,
			SESSION_SECRET: crypto.randomUUID(),
			TOKEN_HASH_PEPPER: crypto.randomUUID(),
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			OTEL_SDK_DISABLED: 'true',
		};

		async function child(migrate: boolean) {
			const proc = Bun.spawn(
				[
					process.execPath,
					...(migrate
						? [join(fixture.app, 'node_modules/@getstrata/cli/cli.ts'), 'migrate']
						: [join(import.meta.dir, 'bench-boot.ts')]),
				],
				{
					cwd: fixture.app,
					env: migrate ? { ...env, MIGRATION_DATABASE_URL: fixture.migrationUrl } : env,
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 60000,
				},
			);

			const [code, out, err] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);

			assert.equal(code, 0, err);

			return out;
		}

		await child(true);
		const samples: Record<string, number[]> = {};

		for (let i = 0; i < runs; i++) {
			const started = performance.now();

			const line = (await child(false)).split('\n').find((row) => row.startsWith('BENCH '));

			assert.ok(line);
			const data: Record<string, number> = JSON.parse(line.slice(6));

			data.processLifetimeMs = performance.now() - started;
			for (const [key, value] of Object.entries(data)) {
				samples[key] ??= [];
				samples[key].push(value);
			}
		}

		measurements.generated = Object.fromEntries(
			Object.entries(samples).map(([name, values]) => [name, stats(values)]),
		);
		const db = new SQL({ ...postgresUrlOptions(fixture.runtimeUrl), max: 4 });

		try {
			await measure('select', async () => db`SELECT 1`);
			await measure('transaction', async () => db.begin(async (tx) => tx`SELECT 1`));
			const pids = new Set<number>();

			await measure(
				'pool',
				async () =>
					Promise.all(
						Array.from({ length: 8 }, async () => {
							const rows = await db`SELECT pg_backend_pid() AS pid, pg_sleep(0.002)`;

							pids.add(rows[0].pid);
						}),
					),
				8,
			);
			measurements.poolBackends = pids.size;
		} finally {
			await db.close();
		}
	} finally {
		await fixture.close();
	}
}

async function redis() {
	const url = process.env.REDIS_URL;

	assert.ok(url);
	const key = `bench:${crypto.randomUUID()}`;

	const client = new RedisClient(url);

	try {
		await client.connect();
		await client.send('SET', [key, 'ok', 'EX', '600']);
		const read = async (connection: RedisClient) => assert.equal(await connection.get(key), 'ok');

		try {
			await measure('redisConnect', async () => {
				const fresh = new RedisClient(url);

				try {
					await fresh.connect();
					await read(fresh);
				} finally {
					fresh.close();
				}
			});
			await measure('redisReused', () => read(client));
			await measure(
				'redisSequential',
				async () => {
					for (let i = 0; i < 32; i++) {
						await read(client);
					}
				},
				32,
			);
			await measure(
				'redisAutoPipeline',
				async () => Promise.all(Array.from({ length: 32 }, () => read(client))),
				32,
			);
		} finally {
			await client.del(key);
		}
	} finally {
		client.close();
	}
}

function pngFixture() {
	function chunk(name: string, bytes: Buffer) {
		const payload = Buffer.concat([Buffer.from(name), bytes]);

		const size = Buffer.alloc(4);

		size.writeUInt32BE(bytes.length);
		const sum = Buffer.alloc(4);

		sum.writeUInt32BE(crc32(payload));

		return Buffer.concat([size, payload, sum]);
	}

	const width = 1280;

	const height = 720;

	const header = Buffer.alloc(13);

	header.writeUInt32BE(width);
	header.writeUInt32BE(height, 4);
	header.set([8, 2], 8);
	const stride = 1 + 3 * width;

	const pixels = Buffer.alloc(stride * height);

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			pixels.set([x, y, x ^ y], y * stride + 1 + 3 * x);
		}
	}

	return Buffer.concat([
		Buffer.from('89504e470d0a1a0a', 'hex'),
		chunk('IHDR', header),
		chunk('IDAT', deflateSync(pixels)),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

async function images() {
	const png = pngFixture();

	measurements.pngBytes = png.length;
	await measure('metadata', async () =>
		assert.equal((await new Bun.Image(png).metadata()).width, 1280),
	);
	for (const format of ['jpeg', 'webp'] as const) {
		for (const quality of [60, 90]) {
			const name = format + quality;

			await measure(name, async () => {
				const result = await transformImageContents(png, { format, quality, width: 320 });

				assert.equal(result.width, 320);
				assert.equal(result.height, 180);
				assert.equal(result.contentType, `image/${format}`);
				measurements[`${name}Bytes`] = result.body.length;
			});
		}
	}
}

const mib = 1024 ** 2;

async function upload(store: LocalStorageDriver, bytes: number, maxBytes = bytes) {
	const chunk = Buffer.alloc(64 * 1024, 'a');

	let remaining = bytes;

	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(
				Buffer.from(
					'--fixture\r\nContent-Disposition: form-data; name="file"; filename="data.txt"\r\nContent-Type: text/plain\r\n\r\n',
				),
			);
		},
		pull(controller) {
			if (remaining > 0) {
				const size = Math.min(remaining, chunk.length);

				controller.enqueue(chunk.subarray(0, size));
				remaining -= size;
			} else {
				controller.enqueue(Buffer.from('\r\n--fixture--\r\n'));
				controller.close();
			}
		},
	});

	const request = new Request('http://localhost/upload', {
		method: 'POST',
		headers: { 'content-type': 'multipart/form-data; boundary=fixture' },
		body,
	});

	const file = await parseMultipartUploadStream(request, 'file', {
		maxBytes,
		allowUnknownMime: false,
	});

	return file.store(store);
}

async function drain(stream: ReadableStream<Uint8Array> | null, expected: number) {
	assert.ok(stream);
	let bytes = 0;

	for await (const chunk of stream) {
		bytes += chunk.length;
	}

	assert.equal(bytes, expected);
}

async function downloads(path: string) {
	const file = Bun.file(path);

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (req) => staticFileResponse(req, file),
	});

	try {
		let etag = '';

		await measure('download', async () => {
			const response = await fetch(server.url);

			assert.equal(response.status, 200);
			await drain(response.body, file.size);
			etag = response.headers.get('etag') ?? '';
			assert.ok(etag);
		});
		await measure('range', async () => {
			const response = await fetch(server.url, { headers: { range: 'bytes=0-127' } });

			assert.equal(response.status, 206);
			assert.equal(response.headers.get('content-range'), `bytes 0-127/${file.size}`);
			await drain(response.body, 128);
		});
		await measure('revalidate', async () => {
			const response = await fetch(server.url, { headers: { 'if-none-match': etag } });

			assert.equal(response.status, 304);
			assert.equal(await response.text(), '');
		});
	} finally {
		await server.stop(true);
	}
}

async function objectStore(path: string) {
	const source = Bun.file(path);

	const target = `${path}.copy`;

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(req) {
			if (req.method === 'PUT') {
				await Bun.write(target, req);

				return new Response(null, { headers: { ETag: '"fixture"' } });
			}

			return new Response(Bun.file(target));
		},
	});

	try {
		const s3 = new S3StorageDriver(
			createS3Client({
				endpoint: server.url.origin,
				accessKeyId: 'fixture',
				secretAccessKey: 'fixture',
				bucket: 'fixture',
				region: 'us-east-1',
			}),
		);

		await measure('s3Put', async () => {
			await s3.writeStream('object', source.stream());
			assert.equal(Bun.file(target).size, source.size);
		});
		await measure('s3Get', async () => drain(await s3.readStream('object'), source.size));
	} finally {
		await server.stop(true);
	}
}

async function files() {
	const root = await mkdtemp(join(tmpdir(), 'strata-bench-'));

	try {
		const local = new LocalStorageDriver(root);

		await assert.rejects(upload(local, mib + 1, mib), /exceeds its byte limit/);
		for (const size of [1, 32, 128]) {
			await measure(`upload${size}`, async () => {
				const key = await upload(local, size * mib);

				assert.equal(Bun.file(join(root, key)).size, size * mib);
				await local.delete(key);
			});

			if (size === 128) {
				continue;
			}

			const path = join(root, await upload(local, size * mib));

			if (size === 1) {
				await objectStore(path);
			} else {
				await downloads(path);
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

await images();
await files();
for (const concurrency of [1, 4]) {
	await measure(
		`argon${concurrency}`,
		async () =>
			Promise.all(
				Array.from({ length: concurrency }, async () => {
					assert.match(await hashPassword('fixture'), /^\$argon2id\$/);
				}),
			),
		concurrency,
	);
}

await generated();
await redis();
console.log(
	JSON.stringify(
		{ bun: Bun.version, platform: process.platform, arch: process.arch, runs, measurements },
		null,
		2,
	),
);
