import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applicationCommands } from '../../../packages/strata-cli/src/applicationCommands';

test('outbox commands use command boots and preserve shutdown failures', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-outbox-cli-'));

	const application = join(root, 'application.mjs');

	const log = spyOn(console, 'log').mockImplementation(() => {});

	try {
		await writeFile(
			application,
			`
let boots = 0;
let stops = 0;
export function bootstrapApp({ migrate, mode }) {
	if (migrate !== false || mode !== 'command') throw new Error('unexpected boot options');
	if (stops !== boots) throw new Error('previous owner was not stopped exactly once');
	const attempt = ++boots;
	return {
		application: { stop: async () => ({ successful: ++stops < 3 }) },
		outboxOperations: attempt === 1 ? {
			listFailed: async limit => {
				if (limit !== 4) throw new Error('incorrect limit');
				return [];
			}
		} : undefined
	};
}
`,
		);

		expect(applicationCommands({ root })).toEqual({});

		const commands = applicationCommands({ root, application });

		const list = await commands['outbox:failed']?.();

		const replay = await commands['outbox:replay']?.();

		if (!list || !replay) {
			throw new Error('Missing outbox commands');
		}

		await list('4');

		expect(log).toHaveBeenCalledWith('No failed outbox deliveries.');
		await expect(replay('event-1', 'listener')).rejects.toThrow('operations binding');

		const error = await Promise.resolve(list()).catch((cause: unknown) => cause);

		if (!(error instanceof AggregateError)) {
			throw new Error('Expected both command and shutdown failures');
		}

		expect(error.errors).toHaveLength(2);
		expect(error.errors[0]).toHaveProperty(
			'message',
			expect.stringContaining('operations binding'),
		);
		expect(error.errors[1]).toHaveProperty('message', expect.stringContaining('shutdown'));
	} finally {
		log.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});
