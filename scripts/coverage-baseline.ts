export const COVERAGE_EXEMPT_FILES = [
	'src/bootstrap/httpKernel.ts',
	'src/bootstrap/inProcessCron.ts',
	'src/bootstrap/schedule.ts',
	'src/bootstrap/secretsGuard.ts',
	'src/bootstrap/web/server.ts',
	'src/bootstrap/web/session.ts',
	'src/cli/commands/new.ts',
	'src/cli/commands/tinker.ts',
	'src/core/cache/redisCacheStore.ts',
	'src/core/database/model.ts',
	'src/core/database/schema/grammars/compileStatements.ts',
	'src/core/database/schema/grammars/grammar.ts',
	'src/core/http/resources.ts',
	'src/core/mail/mailer.ts',
	'src/core/queue/queueMetrics.ts',
	'src/core/queue/redisQueue.ts',
	'src/core/scheduler/osCron.ts',
	'src/core/scheduler/schedule.ts',
	'src/core/storage/storage.ts',
	'src/db/migrations/runner.ts',
	'src/testing/webViewSmoke.ts',
] as const;

export const COVERAGE_EXEMPT_LIMIT = 21;

export const COVERAGE_EXEMPT_SET: ReadonlySet<string> = new Set(COVERAGE_EXEMPT_FILES);
