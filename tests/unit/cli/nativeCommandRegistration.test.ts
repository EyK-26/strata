import { expect, test } from 'bun:test';

import { commands } from '../../../src/cli/register';
import { scaffoldCommands } from '../../helpers/scaffoldCommands';

test('framework CLI runs the same public generators as generated apps', () => {
	// runCli registers the published generators; a repository entry would replace them.
	expect(Object.keys(commands).filter((name) => Object.hasOwn(scaffoldCommands, name))).toEqual([]);
	expect(Object.keys(scaffoldCommands)).toContain('make:model');
});
