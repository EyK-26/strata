import { createInterface } from 'node:readline/promises';

import type { Flags } from './flags.ts';

const FRONTEND_ANSWERS = { '': 'react', react: 'react', api: 'api' } as const;

const WORKSPACE_ANSWERS = { '': 'none', n: 'none', no: 'none', y: 'rls', yes: 'rls' } as const;

/**
 * Ask for the directory, the frontend and the workspaces, each only if no flag set it. A
 * directory that `checkDirectory` refuses is asked again, and a sign-in that needs the React
 * pages settles the frontend. Returns undefined when the input ends or Ctrl+C is pressed
 * before the last answer.
 */
async function askQuestions(
	flags: Flags,
	input: NodeJS.ReadableStream,
	output: NodeJS.WritableStream,
	checkDirectory: (directory: string) => unknown,
): Promise<Flags | undefined> {
	const terminal = createInterface({ input, output });

	const ended = new AbortController();

	terminal.once('close', () => ended.abort());
	terminal.on('SIGINT', () => terminal.close());

	const ask = async (question: string) =>
		(await terminal.question(question, { signal: ended.signal })).trim();

	async function choose<T extends string>(
		question: string,
		answers: Readonly<Record<string, T>>,
	): Promise<T> {
		for (;;) {
			const answer = (await ask(question)).toLowerCase();

			const choice = Object.hasOwn(answers, answer) ? answers[answer] : undefined;

			if (choice !== undefined) {
				return choice;
			}
		}
	}

	async function askDirectory(): Promise<string> {
		for (;;) {
			const answer = (await ask('Directory (strata-app): ')) || 'strata-app';

			try {
				checkDirectory(answer);

				return answer;
			} catch (error) {
				output.write(`${error instanceof Error ? error.message : error}\n`);
			}
		}
	}

	try {
		const directory = flags.directory ?? (await askDirectory());

		const onlyReact = flags.github || flags.oidc || flags.saml;

		const frontend =
			flags.frontend ??
			(onlyReact
				? 'react'
				: await choose('React pages or JSON API only? [react/api] (react): ', FRONTEND_ANSWERS));

		const tenancy =
			flags.tenancy ?? (await choose('Separate workspaces (tenants)? [y/N]: ', WORKSPACE_ANSWERS));

		return { ...flags, directory, frontend, tenancy };
	} catch (error) {
		if (ended.signal.aborted) {
			return undefined;
		}

		throw error;
	} finally {
		terminal.close();
	}
}

export { askQuestions };
