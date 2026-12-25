import { expect, test } from 'bun:test';

import { scaffoldCommands } from '../../../packages/strata-cli/src/scaffold';
import { commands } from '../../../src/cli/register';

test('framework CLI runs the same public generators as generated apps', () => {
	// runCli registers the published generators; a repository entry would replace them.
	expect(Object.keys(commands).filter((name) => Object.hasOwn(scaffoldCommands, name))).toEqual([]);
	expect(Object.keys(scaffoldCommands)).toContain('make:model');
});
