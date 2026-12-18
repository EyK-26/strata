import { ControllerActions, renderAction, type RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

function renderScimParts(plan: StarterFeaturePlan, actions?: ControllerActions) {
	if (!plan.decisions.scim) {
		return null;
	}

	const support = `import { createHash, randomBytes } from "node:crypto";
import type { AppModule } from "@getstrata/bootstrap/contracts";
import { routeParams } from "@getstrata/bootstrap/web/routing";
import type { BusinessRequestPorts, BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { recordAuthEventAfterCommit } from "@getstrata/bootstrap/auth/accountWorkflows";
import { revokeUserSessions } from "@getstrata/core/auth/oneTimeToken";
import { hashPassword } from "@getstrata/core/auth/password";
import { isUniqueConstraintError } from "@getstrata/core/database/errors";
import { BadRequestError, ValidationError } from "@getstrata/core/errors/http";
import { parsePositiveIntParam } from "@getstrata/core/http/validation";
import { User } from "../../models/User.ts";
import { STARTER_AUTH_SERVICES, type StarterAuthServices } from "../../bootstrap/auth.ts";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";

const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";

const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

const CONFIG_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";

const MAX_RESULTS = 200;

// The WHATWG form email grammar, at most 254 characters.
const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_\\\`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

type ScimUser = User;

function tenantId(ports:BusinessRequestPorts): number {
  const tenant = ports.established.tenant;

  if (!tenant) {
    throw new Error("SCIM requires a tenant context.");
  }

  return tenant.id;
}

function readScimUserId(request: Request): number | Response {
  try {
    return parsePositiveIntParam(routeParams(request).id ?? "", "id");
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof ValidationError) {
      return scimError("Invalid id.", 400, "invalidValue");
    }

    throw error;
  }
}

function scimJson(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { ...headers, "content-type": "application/scim+json" },
  });
}

function scimError(detail: string, status: number, scimType?: "invalidFilter" | "invalidValue" | "invalidPath" | "invalidSyntax" | "uniqueness"): Response {
  return scimJson({ schemas: [ERROR_SCHEMA], ...(scimType ? { scimType } : {}), detail, status: String(status) }, status);
}

// One response for an address held in this tenant or in any other, so the answer never
// tells a tenant's SCIM client which workspace holds an account.
function emailInUse(): Response {
  return scimError("userName is already in use.", 409, "uniqueness");
}

function scimTimestamp(value: unknown): string | undefined {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;

  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

function toScimUser(services: StarterAuthServices, user: ScimUser) {
  const email = services.accounts.revealEmail(String(user.get("email") ?? ""));

  const name = String(user.get("name") ?? "");

  const id = String(user.get("id"));

  const active = user.get("is_active") === true || user.get("is_active") === 1;

  const representation = { id, userName: email, name, active };

  return {
    schemas: [USER_SCHEMA],
    id,
    userName: email,
    name: { formatted: name },
    emails: [{ value: email, primary: true }],
    active,
    meta: {
      resourceType: "User",
      location: new URL(\`/scim/v2/Users/\${id}\`, services.config.appUrl).href,
      version: scimVersion(representation),
      created: scimTimestamp(user.get("created_at")),
      lastModified: scimTimestamp(user.get("updated_at")),
    },
  };
}

// A weak entity tag over everything the representation shows.
function scimVersion(representation: Record<string, unknown>): string {
  return \`W/"\${createHash("sha256").update(JSON.stringify(representation)).digest("base64url").slice(0, 22)}"\`;
}

function scimResource(services: StarterAuthServices, user: ScimUser, status = 200): Response {
  const resource = toScimUser(services, user);

  return scimJson(resource, status, { etag: resource.meta.version, location: resource.meta.location });
}

/** RFC 7232 If-Match against the current representation; a mismatch changes nothing. */
function preconditionFailed(request: Request, services: StarterAuthServices, user: ScimUser): Response | null {
  const condition = request.headers.get("if-match");

  if (condition === null || condition.trim() === "*") {
    return null;
  }

  const version = toScimUser(services, user).meta.version;

  const offered = condition.split(",").map((tag) => tag.trim().replace(/^W\\//, ""));

  return offered.includes(version.replace(/^W\\//, "")) ? null : scimError("The resource has changed.", 412);
}

function readUserName(body: Record<string, unknown>): string {
  const emails = body.emails;

  if (Array.isArray(emails) && emails[0] && typeof emails[0] === "object") {
    const value = (emails[0] as { value?: unknown }).value;

    if (typeof value === "string" && value.trim()) {
      return value.trim().toLowerCase();
    }
  }

  return typeof body.userName === "string" ? body.userName.trim().toLowerCase() : "";
}

function readName(body: Record<string, unknown>, fallback: string): string {
  const name = body.name;

  if (name && typeof name === "object") {
    const formatted = (name as { formatted?: unknown; givenName?: unknown; familyName?: unknown }).formatted;

    if (typeof formatted === "string" && formatted.trim()) {
      return formatted.trim();
    }

    const given = (name as { givenName?: unknown }).givenName;

    const family = (name as { familyName?: unknown }).familyName;

    const combined = [given, family].filter((part) => typeof part === "string").join(" ").trim();

    if (combined) {
      return combined;
    }
  }

  if (typeof body.displayName === "string" && body.displayName.trim()) {
    return body.displayName.trim();
  }

  return fallback;
}

function isScimObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEmailAddress(value: string): boolean {
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

// Validate the complete operation before changing profile or account state.
function validateScimProfile(body: Record<string, unknown>, strict = false): Response | null {
  if ("active" in body && typeof body.active !== "boolean") {
    return scimError("active must be a boolean.", 400, "invalidValue");
  }

  const fields = ["userName", "emails", "name", "displayName", "active"];

  if (strict && Object.keys(body).some((key) => !fields.includes(key))) {
    return scimError("Unsupported profile attribute.", 400, "invalidValue");
  }

  if (strict && !fields.some((key) => key in body)) {
    return scimError("A profile value is required.", 400, "invalidValue");
  }

  for (const key of ["userName", "displayName"]) {
    const value = body[key];

    if (key in body && (typeof value !== "string" || !value.trim())) {
      return scimError("Profile strings must be non-empty.", 400, "invalidValue");
    }
  }

  if ("emails" in body) {
    if (!Array.isArray(body.emails) || body.emails.length !== 1) {
      return scimError("Exactly one email value is supported.", 400, "invalidValue");
    }

    const email = body.emails[0];

    if (!isScimObject(email) || typeof email.value !== "string" || !email.value.trim()) {
      return scimError("An email value is required.", 400, "invalidValue");
    }

    if (Object.keys(email).some((key) => !["value", "primary"].includes(key)) || ("primary" in email && email.primary !== true)) {
      return scimError("Only one primary email value is supported.", 400, "invalidValue");
    }
  }

  const address = readUserName(body);

  if (address && !isEmailAddress(address)) {
    return scimError("userName must be an email address.", 400, "invalidValue");
  }

  if ("name" in body) {
    if (!isScimObject(body.name) || Object.keys(body.name).some((key) => !["formatted", "givenName", "familyName"].includes(key))) {
      return scimError("Unsupported name value.", 400, "invalidValue");
    }

    if (!Object.values(body.name).some((value) => typeof value === "string" && value.trim()) || Object.values(body.name).some((value) => typeof value !== "string")) {
      return scimError("Name values must be strings with a non-empty name.", 400, "invalidValue");
    }
  }

  return null;
}

type ScimFilter = { readonly email: string } | { readonly id: string } | null;

/**
 * The supported filters, matched whole: \`userName eq\`, \`emails.value eq\` and \`id eq\` with a JSON
 * string value. Anything else is an error, never a full listing (RFC 7644 section 3.4.2.2).
 */
function parseScimFilter(filter: string): ScimFilter | Response {
  if (!filter.trim()) {
    return null;
  }

  const match = /^\\s*(userName|emails\\.value|id)\\s+eq\\s+("(?:[^"\\\\]|\\\\.)*")\\s*$/i.exec(filter);

  let value: unknown;

  try {
    value = match?.[2] ? JSON.parse(match[2]) : undefined;
  } catch {
    value = undefined;
  }

  if (!match?.[1] || typeof value !== "string") {
    return scimError("Supported filters are userName eq, emails.value eq and id eq with a string value.", 400, "invalidFilter");
  }

  return match[1].toLowerCase() === "id" ? { id: value } : { email: value.trim().toLowerCase() };
}

/** RFC 7644 section 3.4.2.4: integers only; startIndex below 1 means 1, a negative count means 0. */
function readPaging(url: URL): { startIndex: number; count: number } | Response {
  const read = (name: string, fallback: number): number | null => {
    const raw = url.searchParams.get(name);

    if (raw === null) {
      return fallback;
    }

    const value = /^[+-]?\\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;

    return Number.isSafeInteger(value) ? value : null;
  };

  const startIndex = read("startIndex", 1);

  const count = read("count", MAX_RESULTS);

  if (startIndex === null || count === null) {
    return scimError("startIndex and count must be integers.", 400, "invalidValue");
  }

  return { startIndex: Math.max(1, startIndex), count: Math.min(MAX_RESULTS, Math.max(0, count)) };
}

async function applyAccountUpdate(ports:BusinessRequestPorts, services: StarterAuthServices, user: User, name: string, email: string, active?: boolean) {
  const wasActive = user.get("is_active") === true || user.get("is_active") === 1;

  const previousEmail = services.accounts.revealEmail(String(user.get("email") ?? ""));

  const emailChanged = previousEmail !== email;

  // A new address is unproven: it loses verification until its owner verifies it again.
  await user.update({
    name,
    ...(emailChanged ? { ...services.accounts.emailColumns(email), email_verified_at: null } : {}),
    ...(active === undefined ? {} : { is_active: active }),
  });

  // The caller owns the transaction and row lock. Status transitions and email changes fence
  // old proofs; repeated identical state is idempotent and does not advance the epoch.
  const transition = active !== undefined && active !== wasActive;

  if (transition || emailChanged) {
    await revokeUserSessions(ports.database, Number(user.get("id")), { incrementAuthVersion: true });
  }

  if (emailChanged) {
    recordAuthEventAfterCommit(ports.database, services.events, "account-email-change", "success", "scim");
  }

  if (transition) {
    recordAuthEventAfterCommit(ports.database, services.events, active ? "account-reactivation" : "account-suspension", "success", "scim");
  }

  // Reload, so the response shows the stored row, including its new timestamps.
  await user.refresh();
}

async function readScimBody(request: Request): Promise<Record<string, unknown> | Response> {
  try {
    const body: unknown = await request.json();

    return isScimObject(body) ? body : scimError("An object body is required.", 400, "invalidSyntax");
  } catch {
    return scimError("Invalid JSON body.", 400, "invalidSyntax");
  }
}

${actions ? 'export ' : ''}function scimHandler(services: StarterAuthServices, handler: BusinessRouteHandler): BusinessRouteHandler {
  const enabled = services.config.scimEnabled;

  return async (request, ports) => {
    if (!enabled) {
      return scimError("SCIM is off.", 404);
    }

    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      return handler(request, ports);
    }

    try {
      return await ports.database.transaction(database => handler(request, {...ports,database}));
    } catch (error) {
      // The address belongs to another account, possibly in another tenant; the write rolled back.
      if (isUniqueConstraintError(error)) {
        return emailInUse();
      }

      throw error;
    }
  };
}

`;

	const routes = `${
		actions
			? `export function scimApiRoutes(context: ModuleRouteContext): AppRouteMap {
    const { kernel, dependencies } = context;

    const services = dependencies.container.resolve(STARTER_AUTH_SERVICES);

    const controller = new ScimController(services);`
			: `const scimModule: AppModule = {
  name: "scim",
  order: 8,
  routes({ kernel, dependencies }) {
    const services = dependencies.container.resolve(STARTER_AUTH_SERVICES);`
	}

    const scim = [kernel.scimThrottle({
      namespace: services.config.throttleNamespace,
      resolveTenant: services.config.scimTenantForToken,
      maxAttempts: 120,
      decaySeconds: 60,
    })];

    return {
      "/scim/v2/ServiceProviderConfig": {
        GET: kernel.route(scimHandler(services, ${renderAction(
					actions,
					'configuration',
					`async () =>
            scimJson({
              schemas: [CONFIG_SCHEMA],
              patch: { supported: true },
              bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
              filter: { supported: true, maxResults: MAX_RESULTS },
              changePassword: { supported: false },
              sort: { supported: false },
              etag: { supported: true },
              authenticationSchemes: [
                {
                  type: "oauthbearertoken",
                  name: "OAuth Bearer Token",
                  description: "Bearer token in the Authorization header.",
                  specUri: "https://www.rfc-editor.org/rfc/rfc6750",
                  primary: true,
                },
              ],
            })`,
				)},
          ), { scim, csrf: "exempt" }),
      },
      "/scim/v2/Users": {
        GET: kernel.route(scimHandler(services, ${renderAction(
					actions,
					'index',
					`async (request, ports) => {
            const url = new URL(request.url);

            const filter = parseScimFilter(url.searchParams.get("filter") ?? "");

            if (filter instanceof Response) {
              return filter;
            }

            const paging = readPaging(url);

            if (paging instanceof Response) {
              return paging;
            }

            const { startIndex, count } = paging;

            const scope = { tenant_id: tenantId(ports) };

            // An id that is not a positive integer names no user.
            const id = filter && "id" in filter ? (/^[1-9]\\d{0,15}$/.test(filter.id) && Number.isSafeInteger(Number(filter.id)) ? Number(filter.id) : null) : undefined;

            const where = filter === null
              ? scope
              : "email" in filter
                ? { ...scope, ...services.accounts.emailWhere(filter.email) }
                : { ...scope, id: id ?? 0 };

            const totalResults = id === null ? 0 : await ports.database.model(User).where(where).count();

            const page = count === 0 || startIndex > totalResults
              ? []
              : await ports.database.model(User).where(where).orderBy({ column: "id", direction: "ASC" }).offset(startIndex - 1).limit(count).get();

            return scimJson({
              schemas: [LIST_SCHEMA],
              totalResults,
              startIndex,
              itemsPerPage: page.length,
              Resources: page.map((user) => toScimUser(services, user)),
            });
          }`,
				)}), { scim, csrf: "exempt" }),
        POST: kernel.route(scimHandler(services, ${renderAction(
					actions,
					'store',
					`async (request, ports) => {
            const body = await readScimBody(request);

            if (body instanceof Response) {
              return body;
            }

            const invalid = validateScimProfile(body);

            if (invalid) {
              return invalid;
            }

            const email = readUserName(body);

            const name = readName(body, email.split("@")[0] ?? "User");

            if (!email) {
              return scimError("userName is required.", 400, "invalidValue");
            }

            const existing = await ports.database.model(User).where({ ...services.accounts.emailWhere(email), tenant_id: tenantId(ports) }).first();

            if (existing) {
              return emailInUse();
            }

            const hashed = await hashPassword(randomBytes(18).toString("hex"));

            const created = await ports.database.model(User).create({ name, ...services.accounts.emailColumns(email), password: hashed, is_admin: false, is_active: body.active !== false, tenant_id: tenantId(ports) });

            if (!created) {
              return scimError("Could not create user.", 500);
            }

            await created.refresh();
            recordAuthEventAfterCommit(ports.database, services.events, "provisioning", "success", "scim");

            return scimResource(services, created, 201);
          }`,
				)}), { scim, csrf: "exempt" }),
      },
      "/scim/v2/Users/:id": {
        GET: kernel.route(scimHandler(services, ${renderAction(
					actions,
					'show',
					`async (request, ports) => {
            const id = readScimUserId(request);

            if (id instanceof Response) {
              return id;
            }

            const user = await ports.database.model(User).where({ id, tenant_id: tenantId(ports) }).first();

            if (!user) {
              return scimError("User not found.", 404);
            }

            return scimResource(services, user);
          }`,
				)}), { scim, csrf: "exempt" }),
        PUT: kernel.route(scimHandler(services, ${renderAction(
					actions,
					'update',
					`async (request, ports) => {
            const id = readScimUserId(request);

            if (id instanceof Response) {
              return id;
            }

            const body = await readScimBody(request);

            if (body instanceof Response) {
              return body;
            }

            const invalid = validateScimProfile(body);

            if (invalid) {
              return invalid;
            }

            const email = readUserName(body);

            const name = readName(body, email);

            if (!email || !name) {
              return scimError("userName and name are required.", 400, "invalidValue");
            }

            const user = await ports.database.model(User).where({ id, tenant_id: tenantId(ports) }).lockForUpdate().first();

            if (!user) {
              return scimError("User not found.", 404);
            }

            const stale = preconditionFailed(request, services, user);

            if (stale) {
              return stale;
            }

            await applyAccountUpdate(ports, services, user, name, email, typeof body.active === "boolean" ? body.active : undefined);

            return scimResource(services, user);
          }`,
				)}), { scim, csrf: "exempt" }),
        PATCH: kernel.route(scimHandler(services, ${renderAction(
					actions,
					'patch',
					`async (request, ports) => {
            const id = readScimUserId(request);

            if (id instanceof Response) {
              return id;
            }

            const user = await ports.database.model(User).where({ id, tenant_id: tenantId(ports) }).lockForUpdate().first();

            if (!user) {
              return scimError("User not found.", 404);
            }

            const stale = preconditionFailed(request, services, user);

            if (stale) {
              return stale;
            }

            const body = await readScimBody(request);

            if (body instanceof Response) {
              return body;
            }

            if (!Array.isArray(body.schemas) || !body.schemas.includes(PATCH_SCHEMA)) {
              return scimError("Unsupported patch schema.", 400, "invalidSyntax");
            }

            if (!Array.isArray(body.Operations) || body.Operations.length === 0) {
              return scimError("A non-empty Operations array is required.", 400, "invalidSyntax");
            }

            let active: boolean | undefined;

            let name = String(user.get("name") ?? "");

            let email = services.accounts.revealEmail(String(user.get("email") ?? ""));

            for (const operation of body.Operations) {
              if (!isScimObject(operation) || typeof operation.op !== "string" || !["replace", "add"].includes(operation.op.toLowerCase())) {
                return scimError("Only add and replace profile operations are supported.", 400, "invalidSyntax");
              }

              if (operation.path !== undefined && typeof operation.path !== "string") {
                return scimError("Invalid patch path.", 400, "invalidPath");
              }

              const path = typeof operation.path === "string" ? operation.path.toLowerCase() : "";

              let value: Record<string, unknown>;

              if (!path) {
                if (!isScimObject(operation.value)) {
                  return scimError("A profile object is required.", 400, "invalidValue");
                }

                value = operation.value;
              } else if (path === "username") {
                value = { userName: operation.value };
              } else if (path === "emails") {
                value = { emails: operation.value };
              } else if (path === "name.formatted") {
                value = { name: { formatted: operation.value } };
              } else if (path === "displayname" || (path === "name" && typeof operation.value === "string")) {
                value = { displayName: operation.value };
              } else if (path === "name") {
                value = { name: operation.value };
              } else if (path === "active") {
                value = { active: operation.value };
              } else {
                return scimError("Unsupported patch path.", 400, "invalidPath");
              }

              const invalid = validateScimProfile(value, true);

              if (invalid) {
                return invalid;
              }

              email = readUserName(value) || email;
              name = readName(value, name);

              if (typeof value.active === "boolean") {
                active = value.active;
              }
            }

            await applyAccountUpdate(ports, services, user, name, email, active);

            return scimResource(services, user);
          }`,
				)}), { scim, csrf: "exempt" }),
        DELETE: kernel.route(scimHandler(services, ${renderAction(
					actions,
					'destroy',
					`async (request, ports) => {
            const id = readScimUserId(request);

            if (id instanceof Response) {
              return id;
            }

            const user = await ports.database.model(User).where({ id, tenant_id: tenantId(ports) }).lockForUpdate().first();

            if (!user) {
              return scimError("User not found.", 404);
            }

            const stale = preconditionFailed(request, services, user);

            if (stale) {
              return stale;
            }

            await user.delete();
            recordAuthEventAfterCommit(ports.database, services.events, "account-deletion", "success", "scim");

            return new Response(null, { status: 204 });
          }`,
				)}), { scim, csrf: "exempt" }),
      },
    };
  }${actions ? '' : ',\n};\n\nexport default scimModule;'}
`;

	return { support, routes };
}

function renderScimModule(plan: StarterFeaturePlan): string | null {
	const parts = renderScimParts(plan);

	return parts ? parts.support + parts.routes : null;
}

export function renderScimHttp(plan: StarterFeaturePlan): RenderedHttpFeature | null {
	const actions = new ControllerActions('ScimController');

	const parts = renderScimParts(plan, actions);

	if (!parts) {
		return null;
	}

	return {
		files: {
			'http/controllers/ScimController.ts':
				parts.support
					.replace('import type { AppModule } from "@getstrata/bootstrap/contracts";\n', '')
					.replace(
						'import { STARTER_AUTH_SERVICES, type StarterAuthServices }',
						'import type { StarterAuthServices }',
					) +
				actions.render('  constructor(private readonly services: StarterAuthServices) {}', [
					'services',
				]),
		},
		api: { name: 'scimApiRoutes', source: parts.routes },
	};
}

export { renderScimModule };
