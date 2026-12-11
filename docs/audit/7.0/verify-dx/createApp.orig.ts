import { defineApp, type BootstrappedApp, type BootstrapOptions } from "@getstrata/bootstrap/application";
import { resolve } from "node:path";
import config from "../config/app.ts";
import paths from "../../strata.config.ts";
import { databaseOptions } from "./database.ts";
import { createStarterAuthServices, STARTER_AUTH_SERVICES } from "./auth.ts";
import { modelDefinitions } from "../models/register.ts";
import { applicationRoutes } from "../routes/index.ts";
import { migrate } from "../db/migrate.ts";
import { listeners } from "../outbox/registry.ts";

const { bootstrapApp, createApp, createAppServer } = defineApp({
  ...config,
  root: resolve(import.meta.dir, "../.."),
  modulesDirectory: paths.modulesDirectory,
  database: databaseOptions,
  auth: { create: createStarterAuthServices, token: STARTER_AUTH_SERVICES },
  models: modelDefinitions,
  routes: applicationRoutes,
  migrate,
  outbox: { listeners },
  health: async database => {
    const applied = await database.execute({ text: "SELECT name FROM framework_migrations WHERE name = '0001_starter_schema'", params: [] });

    return applied.length === 1;
  },
});

export { bootstrapApp, createApp, createAppServer };
export type { BootstrappedApp, BootstrapOptions };
