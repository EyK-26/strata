import type { StarterFeaturePlan } from './featurePlan.ts';

const encryptionRotationMigrationName = '0003_encryption_rotation';

/** The checkpoint table `strata encryption:rotate` resumes from. */
function renderEncryptionRotationMigration(plan: StarterFeaturePlan): string {
	return `import { createFieldEncryptionRotationMigration } from "@getstrata/core/crypto/fieldEncryptionRotation";

// Rotation checkpoints are maintenance state: only the migration${plan.decisions.rls ? ' and operations roles' : ' role and the command'} use them.
export default createFieldEncryptionRotationMigration("${encryptionRotationMigrationName}");
`;
}

export { encryptionRotationMigrationName, renderEncryptionRotationMigration };
