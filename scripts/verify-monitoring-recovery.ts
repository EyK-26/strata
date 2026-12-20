/** Local end-to-end file discovery, Redis outage, and alert delivery rehearsal. */
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { streamQueueKey } from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import {
	availablePort,
	createChildSupervisor,
	type ObservedChild,
	throwFailures,
} from '../tests/helpers/childSupervisor';

assert.ok(process.env.REDIS_URL, 'Set REDIS_URL to your local Redis test fixture.');
const redis = new URL(process.env.REDIS_URL);

assert.equal(
	redis.protocol,
	'redis:',
	'The fixture proxy requires a local plaintext Redis listener.',
);
assert.ok(
	['localhost', '127.0.0.1'].includes(redis.hostname),
	'Use a loopback Redis test fixture.',
);
const prometheus = Bun.which(process.env.PROMETHEUS_BIN ?? 'prometheus');

const alertmanager = Bun.which(process.env.ALERTMANAGER_BIN ?? 'alertmanager');

assert.ok(prometheus, 'Install prometheus or set PROMETHEUS_BIN.');
assert.ok(alertmanager, 'Install alertmanager or set ALERTMANAGER_BIN.');

const directory = await mkdtemp(join(tmpdir(), 'strata-monitoring-'));

const failures: unknown[] = [];

const supervisor = createChildSupervisor({
	interruption: 'Monitoring rehearsal interrupted.',
	failures,
});

const children: ObservedChild[] = [];

const token = crypto.randomUUID();

const queue = `monitoring-rehearsal:${crypto.randomUUID()}`;

const backlog = streamQueueKey(`${queue}:default`);

const oracle = new RedisClient(redis.href, { autoReconnect: false });

const sockets = new Set<Socket>();

const deliveries: string[] = [];

let offline = false;

let receiver: ReturnType<typeof Bun.serve> | undefined;

// Disconnect only the collectors in this rehearsal. The shared Redis server stays up.
const proxy = createServer((client) => {
	if (offline) {
		client.destroy();

		return;
	}

	const upstream = createConnection({ host: redis.hostname, port: Number(redis.port || 6379) });

	sockets.add(client);
	client.on('error', () => client.destroy());
	upstream.on('error', () => upstream.destroy());
	client.on('close', () => {
		sockets.delete(client);
		upstream.destroy();
	});
	upstream.on('close', () => client.destroy());
	client.pipe(upstream).pipe(client);
});

async function receiveAlert(request: Request) {
	if (request.method !== 'POST' || new URL(request.url).pathname !== '/alerts') {
		return new Response(null, { status: 404 });
	}

	const body = await request.json();

	if (
		!body ||
		typeof body !== 'object' ||
		!('receiver' in body && 'alerts' in body && 'status' in body) ||
		body.receiver !== 'rehearsal' ||
		!Array.isArray(body.alerts) ||
		body.alerts.length !== 1 ||
		body.alerts[0]?.labels?.alertname !== 'StrataQueueCollectorUnavailable' ||
		body.alerts[0].status !== body.status ||
		(body.status !== 'firing' && body.status !== 'resolved')
	) {
		return new Response(null, { status: 400 });
	}

	deliveries.push(body.status);

	return new Response(null, { status: 204 });
}

function launch(command: string[], env: Record<string, string | undefined> = {}) {
	const child = supervisor.observe(
		Bun.spawn(command, { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' }),
	);

	children.push(child);
}

async function until(description: string, probe: () => boolean | Promise<boolean>) {
	const deadline = performance.now() + 30_000;

	do {
		supervisor.check();
		for (const { child, output, error } of children) {
			assert.equal(child.exitCode, null, `Monitor child ${child.pid} exited.\n${output}\n${error}`);
		}

		if (await probe()) {
			return;
		}

		await Bun.sleep(200);
	} while (performance.now() < deadline);

	throw new Error(`Timed out waiting for ${description}.`);
}

try {
	receiver = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: receiveAlert });
	await new Promise<void>((resolve, reject) => {
		proxy.once('error', reject);
		proxy.listen(0, '127.0.0.1', resolve);
	});
	const address = proxy.address();

	assert.ok(address && typeof address !== 'string');
	const redisProxy = new URL(redis);

	redisProxy.host = `127.0.0.1:${address.port}`;
	const targets: string[] = [];

	const targetFile = join(directory, 'targets.json');

	const tokenFile = join(directory, 'token');

	const readyQueue = 'strata_queue_unfinished_jobs{priority="default"}';

	const unavailable = 'strata_queue_collector_success == 0';

	const originalIds = await Promise.all(
		['first', 'second'].map((value) => oracle.send('XADD', [backlog, '*', 'payload', value])),
	);

	// Reserve and bind one port at a time so each service occupies its port before another probe.
	for (let replica = 0; replica < 3; replica++) {
		const port = await availablePort();

		const addr = `127.0.0.1:${port}`;

		launch([process.execPath, join(import.meta.dir, 'fixtures/operations/metricsTarget.ts')], {
			PORT: String(port),
			REHEARSAL_METRICS_TOKEN: token,
			REHEARSAL_REDIS_URL: redisProxy.href,
			REHEARSAL_QUEUE_PREFIX: queue,
		});
		await until('an authenticated target', async () => {
			const response = await supervisor
				.fetch(`http://${addr}/metrics`, { headers: { authorization: `Bearer ${token}` } })
				.catch(() => undefined);

			return (await response?.text())?.includes('strata_queue_collector_success 1') ?? false;
		});
		targets.push(addr);
	}

	const configureTargets = async (count: number) => {
		const next = `${targetFile}.tmp`;

		await writeFile(next, JSON.stringify([{ targets: targets.slice(0, count) }]));
		await rename(next, targetFile);
	};

	await configureTargets(2);
	await writeFile(tokenFile, token, { mode: 0o600 });

	const alertmanagerConfig = join(directory, 'alertmanager.yml');

	await writeFile(
		alertmanagerConfig,
		JSON.stringify({
			route: {
				receiver: 'rehearsal',
				group_wait: '0s',
				group_interval: '1s',
				repeat_interval: '1h',
			},
			receivers: [
				{
					name: 'rehearsal',
					webhook_configs: [{ url: new URL('/alerts', receiver.url), send_resolved: true }],
				},
			],
		}),
	);
	const alertAddress = `127.0.0.1:${await availablePort()}`;

	launch([
		alertmanager,
		`--config.file=${alertmanagerConfig}`,
		`--storage.path=${join(directory, 'alertmanager')}`,
		`--web.listen-address=${alertAddress}`,
		'--cluster.listen-address=',
	]);
	const ready = async (address: string) => {
		const response = await supervisor.fetch(`http://${address}/-/ready`).catch(() => undefined);

		await response?.body?.cancel();

		return response?.ok ?? false;
	};

	await until('Alertmanager readiness', () => ready(alertAddress));
	const config = join(directory, 'prometheus.yml');

	const rules = join(directory, 'rules.yml');

	await writeFile(
		rules,
		JSON.stringify({
			groups: [
				{
					name: 'rehearsal',
					rules: [
						{ record: 'strata:queue_unfinished_jobs:max', expr: `max(${readyQueue})` },
						{
							alert: 'StrataQueueCollectorUnavailable',
							expr: `count(${unavailable}) == 3`,
							for: '1s',
						},
					],
				},
			],
		}),
	);
	await writeFile(
		config,
		JSON.stringify({
			global: { scrape_interval: '500ms', evaluation_interval: '500ms', scrape_timeout: '400ms' },
			rule_files: [rules],
			scrape_configs: [
				{
					job_name: 'strata-rehearsal',
					file_sd_configs: [{ files: [targetFile], refresh_interval: '1s' }],
					authorization: { credentials_file: tokenFile },
				},
			],
			alerting: { alertmanagers: [{ static_configs: [{ targets: [alertAddress] }] }] },
		}),
	);
	const addressPrometheus = `127.0.0.1:${await availablePort()}`;

	launch([
		prometheus,
		`--config.file=${config}`,
		`--storage.tsdb.path=${join(directory, 'prometheus')}`,
		`--web.listen-address=${addressPrometheus}`,
	]);
	await until('Prometheus readiness', () => ready(addressPrometheus));

	async function samples(expression: string): Promise<number[]> {
		const url = new URL('/api/v1/query', `http://${addressPrometheus}`);

		url.searchParams.set('query', expression);
		const response = await supervisor.fetch(url);

		assert.ok(response.ok, `Prometheus query failed: ${expression}.`);
		const body = await response.json();

		assert.ok(body && typeof body === 'object' && 'data' in body);
		assert.ok(body.data && typeof body.data === 'object' && 'resultType' in body.data);
		assert.equal(body.data.resultType, 'vector');
		assert.ok('result' in body.data && Array.isArray(body.data.result));

		return body.data.result.map(({ value }: { value: [number, string] }) => Number(value[1]));
	}

	const healthy = async (replicas: number) =>
		(await samples('count(up{job="strata-rehearsal"} == 1)'))[0] === replicas;

	await until('two initial scrape targets', () => healthy(2));
	await configureTargets(3);
	await until('a discovered third target and one shared backlog value', async () => {
		const replicaValues = await samples(readyQueue);

		return (
			(await healthy(3)) &&
			replicaValues.length === 3 &&
			replicaValues.every((value) => value === 2) &&
			(await samples('strata:queue_unfinished_jobs:max'))[0] === 2
		);
	});
	assert.equal(deliveries.length, 0);

	offline = true;
	for (const socket of sockets) {
		socket.destroy();
	}

	await until(
		'three reachable targets exposing unavailable collectors without stale backlog',
		async () =>
			(await healthy(3)) &&
			(await samples(unavailable)).length === 3 &&
			(await samples(readyQueue)).length === 0 &&
			(await samples('strata:queue_unfinished_jobs:max')).length === 0,
	);
	await until('firing webhook receipt', () => deliveries.includes('firing'));

	offline = false;
	await until(
		'all collectors and the shared backlog recovering',
		async () =>
			(await samples('strata_queue_collector_success == 1')).length === 3 &&
			(await samples('strata:queue_unfinished_jobs:max'))[0] === 2,
	);
	await until('resolved webhook receipt', () => deliveries.includes('resolved'));
	assert.equal(deliveries[0], 'firing');
	assert.equal(deliveries.at(-1), 'resolved');
	const entries: Array<[string, string[]]> = await oracle.send('XRANGE', [backlog, '-', '+']);

	assert.deepEqual(entries, [
		[originalIds[0], ['payload', 'first']],
		[originalIds[1], ['payload', 'second']],
	]);
	await configureTargets(2);
	await until(
		'removed discovery target disappearing from scrapes',
		async () => (await healthy(2)) && (await samples(readyQueue)).length === 2,
	);
	console.log(
		'Discovery 2 → 3 → 2, shared backlog 2, Redis outage and recovery, firing and resolved webhooks verified.',
	);
} catch (error) {
	failures.push(error);
} finally {
	for (const result of await Promise.allSettled(
		children.map((child) => supervisor.stop(child, 3000)),
	)) {
		if (result.status === 'rejected') {
			failures.push(result.reason);
		} else {
			failures.push(...result.value.errors);

			if (result.value.forced) {
				failures.push(new Error('A monitoring child needed SIGKILL.'));
			}
		}
	}

	for (const socket of sockets) {
		socket.destroy();
	}

	for (const result of await Promise.allSettled([
		new Promise<void>((resolve) => proxy.close(() => resolve())),
		receiver?.stop(true),
		oracle.del(backlog).finally(() => oracle.close()),
		rm(directory, { recursive: true, force: true }),
	])) {
		if (result.status === 'rejected') {
			failures.push(result.reason);
		}
	}

	supervisor.release();
}

throwFailures(failures, 'Monitoring rehearsal and cleanup failed.');
