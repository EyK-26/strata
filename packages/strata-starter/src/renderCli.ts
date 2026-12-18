import type { StarterFeaturePlan } from './featurePlan.ts';

function renderCliRegisterTs(plan?: StarterFeaturePlan): string {
	return `import type { StrataCommandMap } from "@getstrata/cli";

const commands: StrataCommandMap = {${plan?.decisions.initialAdmin ? '\n  "auth:provision-admin": async () => (await import("./initialAdmin.ts")).initialAdminCommand,' : ''}${plan ? '\n  "encryption:rotate": async () => (await import("./encryptionRotation.ts")).encryptionRotationCommand,' : ''}

};

export { commands };
`;
}

export { renderCliRegisterTs };
