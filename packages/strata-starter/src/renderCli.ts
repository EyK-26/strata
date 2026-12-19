function renderCliRegisterTs(): string {
	return `import { discoverCommands } from "@getstrata/cli";
import { join } from "node:path";

// Each file in commands/ exports a named application command.
export const commands = await discoverCommands(join(import.meta.dir, "commands"));
`;
}

export { renderCliRegisterTs };
