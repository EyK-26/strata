function renderCliRegisterTs(): string {
	return `import type { StrataCommandMap } from "@getstrata/cli";

// Application commands: name -> loader of the handler. The published CLI already provides
// migrate, auth:provision-admin, encryption:rotate and the queue and outbox commands.
const commands: StrataCommandMap = {};

export { commands };
`;
}

export { renderCliRegisterTs };
