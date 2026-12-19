import type { StarterFeaturePlan } from './featurePlan.ts';

function renderInitialAdminMigration(plan: StarterFeaturePlan): string | null {
	if (!plan.decisions.initialAdmin) {
		return null;
	}

	return `import { Schema } from "@getstrata/core/database/schema";
import { guardMigrationRollback } from "@getstrata/core/database/migrations";
import type { Migration } from "@getstrata/core/database/migrations/types";

const migration: Migration = {
  name: "0004_initial_admin_provisioning",

  async up(db) {
    await Schema.run(db, schema => {
      schema.create("initial_admin_provisioning", table => {
        table.integer("id").primary();
        table.text("email");
        table.timestamp("provisioned_at").defaultRaw("CURRENT_TIMESTAMP");
      });
    });
  },

  async down(db, context) {
    await guardMigrationRollback(context, {
      hasHistory: async () => (await db.unsafe("SELECT id FROM initial_admin_provisioning")).length > 0,
      message: "Cannot discard a completed initial-admin provisioning claim.",
    });
    await Schema.run(db, schema => { schema.drop("initial_admin_provisioning"); });
  },
};

export default migration;
`;
}

export { renderInitialAdminMigration };
