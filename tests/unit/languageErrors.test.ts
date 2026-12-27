/** Refusals answer in the visitor's language; codes, logs and recorded errors stay English. */
import { describe, expect, spyOn, test } from 'bun:test';

import type { AuthUser } from '#core/auth/authContext';
import { AuthenticationRequiredError } from '#core/auth/authOutcome';
import { withheldMessage, withheldRole } from '#core/auth/withheldRole';
import { PersistenceError, RecordNotFoundError } from '#core/database/errors';
import {
	ConflictError,
	HttpError,
	InvalidCredentialsError,
	toHttpError,
	ValidationError,
} from '#core/errors/http';
import { createBodyLimit } from '#core/http/bodySizeLimitMiddleware';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { errorResponse } from '#core/http/response';
import { throttleUnavailableResponse } from '#core/http/throttleMiddleware';
import { tooManyRequestsResponse } from '#core/http/throttleResponse';
import { webErrorResponse } from '#core/http/webErrorResponse';
import { appLogger, Logger, runWithLogger } from '#core/logging/logger';
import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { runQueueJob } from '#core/queue/jobRunner';
import type { QueueServices } from '#core/queue/queueServices';
import { htmlErrorResponse, notFoundHtmlResponse } from '#core/view/webErrorView';

import { expectMarked, useMarkedLanguage } from '../helpers/markedLanguage';

useMarkedLanguage();

const request = new Request('https://app.test/things', { headers: { accept: 'text/html' } });

const json = async (error: unknown) => {
	const response = errorResponse(error, request, false);

	const body = (await response.json()) as { error: string; code: string; details?: unknown };

	return { status: response.status, ...body };
};

const page = async (error: unknown) => {
	const response = await webErrorResponse(error, request, {
		enabled: true,
		logServerError: false,
	});

	return response as Response;
};

const cases: readonly [error: unknown, status: number, code: string, text: string][] = [
	[new HttpError(400, 'Bad Request'), 400, 'bad_request', 'Bad Request'],
	[new AuthenticationRequiredError(), 401, 'unauthorized', 'Unauthorized'],
	[new HttpError(403, 'Forbidden'), 403, 'forbidden', 'Forbidden'],
	[new RecordNotFoundError(), 404, 'not_found', 'Record not found.'],
	[new ConflictError(), 409, 'conflict', 'Conflict'],
	[new HttpError(413, 'Payload Too Large'), 413, 'payload_too_large', 'Payload Too Large'],
	[new ValidationError(), 422, 'validation_failed', 'The given data was invalid.'],
	[
		new HttpError(423, 'Password confirmation required.'),
		423,
		'password_confirmation_required',
		'Password confirmation required.',
	],
	[new HttpError(429, 'Too many requests.'), 429, 'too_many_requests', 'Too many requests.'],
	[new HttpError(500, 'Internal server error.'), 500, 'internal_error', 'Internal server error.'],
	[new HttpError(503, 'Service Unavailable'), 503, 'service_unavailable', 'Service Unavailable'],
	[
		new HttpError(504, 'Request deadline exceeded.'),
		504,
		'gateway_timeout',
		'Request deadline exceeded.',
	],
];

describe('JSON refusals', () => {
	for (const [error, status, code, text] of cases) {
		test(`${status}`, async () => {
			expect(await json(error)).toEqual({ status, code, error: `[[${text}]]` });
		});
	}

	test('field errors are translated once', async () => {
		expect(
			await json(new ValidationError(undefined, { name: ['The value is already in use.'] })),
		).toMatchObject({
			error: '[[The given data was invalid.]]',
			details: { name: ['[[The value is already in use.]]'] },
		});
	});

	test("the application's renderError gets the translation", async () => {
		const response = runWithRequestMeta(
			{
				ipAddress: null,
				userAgent: null,
				jsonErrorRenderer: ({ message, code }) => ({ message, code }),
			},
			() => errorResponse(new ConflictError(), request, false),
		);

		expect(await response.json()).toEqual({ message: '[[Conflict]]', code: 'conflict' });
	});

	test('a SCIM client reads English', async () => {
		const response = runWithRequestMeta({ ipAddress: null, userAgent: null, scim: true }, () =>
			errorResponse(new ConflictError(), request, false),
		);

		expect(await response.json()).toMatchObject({ detail: 'Conflict' });
	});

	test('a persistence failure', async () => {
		expect((await json(new PersistenceError('DATABASE_UNIQUE_CONSTRAINT'))).error).toBe(
			'[[A record with these values already exists.]]',
		);
	});
});

describe('records and roles', () => {
	test('a missing record is named, while the error itself stays English', () => {
		// A model called what a catalogue text is, so that the lookup of its name shows.
		const error = new RecordNotFoundError({ model: 'name', id: '999' });

		expect(toHttpError(error)?.message).toBe('[[<<name>> 999 not found.]]');
		expect(error.message).toBe('name 999 not found.');
	});

	test('a job records its error in English', async () => {
		const registry = new JobRegistry();

		registry.register(
			'missing-record',
			() =>
				new (class extends Job {
					override readonly maxAttempts = 1;

					async handle() {
						throw new RecordNotFoundError({ model: 'name', id: '999' });
					}
				})(),
		);
		const recorded: string[] = [];

		const services: Pick<QueueServices, 'runAttempt' | 'recordFailure'> = {
			runAttempt: (_job, context, work) => work(context),
			async recordFailure(input) {
				recorded.push(input.exception);

				return {
					id: 1,
					job_name: input.jobName,
					job_id: input.jobId ?? null,
					payload: input.payload,
					exception: input.exception,
					failed_at: new Date(),
				};
			},
		};

		const logger = new Logger('queue', { level: 'info', sink: { write: () => {} } });

		await runWithLogger(logger, () =>
			expect(
				runQueueJob(
					{ name: 'missing-record', jobId: 'queue:1', payload: {}, attempts: 0 },
					services,
					registry,
					{ inline: true },
				),
			).rejects.toThrow('name 999 not found.'),
		);
		expect(recorded).toEqual([expect.stringContaining('name 999 not found.')]);
		expect(recorded[0]).not.toContain('[[');
	});

	test('a role that cannot be used yet says what is missing', () => {
		const lacking = (mfaEnabled: boolean, emailVerifiedAt: string | null) => ({
			...withheldRole(['edit'], { mfaEnabled, emailVerifiedAt } as unknown as AuthUser),
		});

		for (const [user, missing] of [
			[lacking(false, '2020-01-01'), 'multi-factor authentication'],
			[lacking(true, null), 'a verified email address'],
			[lacking(false, null), 'multi-factor authentication and a verified email address'],
		] as const) {
			expect(withheldMessage(user)).toBe(
				`[[Using the rights of your role in this workspace may need [[${missing}]].]]`,
			);
			expect(withheldMessage(user, 'edit')).toBe(
				`[[Your role in this workspace has the ability edit, which needs [[${missing}]].]]`,
			);
		}
	});
});

describe('error pages', () => {
	test('title, message, chrome and field names', async () => {
		const response = await page(
			new ValidationError(undefined, { email: ['The value is already in use.'] }),
		);

		const html = await response.text();

		expect(response.status).toBe(422);
		expect(html).toContain('<html lang="de">');
		expect(html).toContain('<h1>[[The given data was invalid.]]</h1>');
		expect(html).toContain('[[Home]]</a>');
		expect(html).toContain('[[Go back]]</a>');
		expect(html).toContain('<li>&lt;&lt;email&gt;&gt;: [[The value is already in use.]]</li>');
		expect(html).not.toContain('[[[[');
	});

	for (const [error, status, title, message] of [
		[new HttpError(403, 'Forbidden'), 403, 'Forbidden', 'Forbidden'],
		[new RecordNotFoundError(), 404, 'Not Found', 'Record not found.'],
		[new ConflictError(), 409, 'Conflict', 'Conflict'],
		[new InvalidCredentialsError(), 401, 'Unauthorized', 'Unauthorized'],
		[new HttpError(500, 'Internal server error.'), 500, 'Server Error', 'Something went wrong.'],
		[new HttpError(503, 'The pool is empty.'), 503, 'Service Unavailable', 'Service Unavailable'],
	] as const) {
		test(`${status}`, async () => {
			const html = await (await page(error)).text();

			expect(html).toContain(`<h1>[[${title}]]</h1>`);
			// A message that only repeats the title is not said twice.
			expect(html.includes(`<p>[[${message}]]</p>`)).toBe(message !== title);
			expect(html).not.toContain('The pool is empty.');
		});
	}

	test('an application render function gets finished texts', async () => {
		const response = await htmlErrorResponse(
			{ status: 409, title: 'Conflict', message: 'Conflict' },
			async ({ title, message }) => `${title}|${message}`,
		);

		expect(await response.text()).toBe('[[Conflict]]|[[Conflict]]');
	});

	test('the page of a missing address', async () => {
		expect(await (await notFoundHtmlResponse()).text()).toContain(
			'[[The page you requested was not found.]]',
		);
	});

	test('too many requests and an unavailable rate limit', async () => {
		const meta = { ipAddress: null, userAgent: null, request, viewsEnabled: true };

		const limited = await runWithRequestMeta(meta, () =>
			tooManyRequestsResponse(request, 'Too many attempts. Try again later.', 5),
		);

		const html = await limited.text();

		expect(html).toContain('<h1>[[Too Many Requests]]</h1>');
		expect(html).toContain('<p>[[Too many attempts. Try again later.]]</p>');

		const unavailable = await runWithRequestMeta(meta, () => throttleUnavailableResponse());

		// The page of a server failure does not say more in production.
		expect(await unavailable.text()).toContain('<h1>[[Service Unavailable]]</h1>');

		const refused = await runWithRequestMeta({ ...meta, errorFormat: 'json' }, () =>
			throttleUnavailableResponse(),
		);

		expect(await refused.json()).toMatchObject({
			error: '[[Rate limiting is temporarily unavailable.]]',
		});
	});

	test('a body over its limit', async () => {
		const limit = createBodyLimit(3);

		for (const headers of [{}, { 'content-length': '4' }] as Record<string, string>[]) {
			const post = new Request('https://app.test/', {
				method: 'POST',
				body: 'four',
				headers: { accept: 'application/json', ...headers },
			});

			const response = await limit(post, async () => new Response(await post.text()), false);

			const body = (await response?.json()) as { error: string };

			expect(body.error).toBe('[[The request must not be larger than 3 B.]]');
			expectMarked(body.error);
		}
	});
});

test('the log keeps the English error', async () => {
	const logged = spyOn(appLogger, 'error').mockImplementation(() => {});

	try {
		const response = errorResponse(new HttpError(500, 'Internal server error.'), request);

		expect(await response.json()).toMatchObject({ error: '[[Internal server error.]]' });
		expect(logged.mock.calls[0]?.[1]?.error).toHaveProperty('message', 'Internal server error.');
	} finally {
		logged.mockRestore();
	}
});
