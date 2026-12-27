import { revokeUserSessions } from '#core/auth/oneTimeToken';
import type { SelectedSession } from '#core/contracts/persistence';
import { isUniqueConstraintError } from '#core/database/errors';
import { HttpError } from '#core/errors/http';
import { mapRequestError } from '#core/http/requestError';
import { logServerError } from '#core/http/webErrorResponse';
import type { OpenApiRouteMap } from '#core/openapi/registeredRoute';
import type { AuthEvents } from '#core/security/securityEvents';

import type { BusinessRequestPorts, BusinessRouteHandler } from '../persistenceContracts';

import type { AccountDirectoryDefinition, AccountStore } from './accountDirectory';
import { recordAuthEventAfterCommit } from './accountWorkflows';
import { scimOpenApi } from './scimContracts';
import { revokeScimCredentials } from './scimLifecycle';
import {
	patchScimProfile,
	readScimBody,
	readScimProfile,
	SCIM_LIMIT,
	SCIM_LIST,
	SCIM_PATCH,
	SCIM_ROOT as ROOT,
	SCIM_USER,
	scimDisplayName,
	scimError,
	scimFilter,
	scimJson,
	type ScimName,
	scimPage,
	ScimProblem,
	type ScimProfile,
	scimTag,
	scimTagMatches,
} from './scimProtocol';

const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu;

const NOT_FOUND = new ScimProblem(404, 'Resource not found.');

interface Row {
	id: string;
	user_id: number;
	user_name: string;
	external_id: string | null;
	email: string;
	email_type: string | null;
	name: ScimName;
	display_name: string | null;
	is_active: boolean;
	created_at: Date;
	updated_at: Date;
}

const SCIM_JOIN = `FROM auth_scim_profiles p
	JOIN users u ON u.id = p.user_id AND u.tenant_id = p.tenant_id
	WHERE p.tenant_id = $1 AND p.deleted_at IS NULL`;

const SCIM_SELECT = `SELECT p.id, p.user_id, p.user_name, p.external_id, p.email_type, p.name, p.display_name,
	u.email, u.is_active, u.created_at, greatest(u.updated_at, p.updated_at) AS updated_at`;

function methodNotAllowed(allow: string) {
	return scimError(405, 'Method not allowed for this resource.', undefined, { allow });
}

function scimDiscovery(appUrl: string) {
	const location = (suffix: string) => new URL(`${ROOT}${suffix}`, appUrl).href;

	const schemaEntry = {
		schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
		id: SCIM_USER,
		name: 'User',
		attributes: [
			{ name: 'userName', type: 'string', required: true, uniqueness: 'server' },
			{ name: 'externalId', type: 'string', caseExact: true },
			{
				name: 'name',
				type: 'complex',
				subAttributes: [
					{ name: 'formatted', type: 'string' },
					{ name: 'givenName', type: 'string' },
					{ name: 'familyName', type: 'string' },
					{ name: 'middleName', type: 'string' },
					{ name: 'honorificPrefix', type: 'string' },
					{ name: 'honorificSuffix', type: 'string' },
				],
			},
			{ name: 'displayName', type: 'string' },
			{ name: 'active', type: 'boolean' },
			{
				name: 'emails',
				type: 'complex',
				multiValued: true,
				subAttributes: [
					{ name: 'value', type: 'string' },
					{ name: 'type', type: 'string' },
					{ name: 'primary', type: 'boolean' },
				],
			},
		],
		meta: { resourceType: 'Schema', location: location(`/Schemas/${SCIM_USER}`) },
	};

	const resourceType = {
		schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
		id: 'User',
		name: 'User',
		endpoint: '/Users',
		schema: SCIM_USER,
		meta: { resourceType: 'ResourceType', location: location('/ResourceTypes/User') },
	};

	const configuration = {
		schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
		patch: { supported: true },
		bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
		filter: { supported: true, maxResults: SCIM_LIMIT },
		changePassword: { supported: false },
		sort: { supported: false },
		etag: { supported: true },
		authenticationSchemes: [
			{
				type: 'oauthbearertoken',
				name: 'Bearer token',
				description: 'Workspace provisioning token.',
				specUri: 'https://www.rfc-editor.org/rfc/rfc6750',
				primary: true,
			},
		],
		meta: { resourceType: 'ServiceProviderConfig', location: location('/ServiceProviderConfig') },
	};

	const list = (entry: object) => ({
		schemas: [SCIM_LIST],
		totalResults: 1,
		startIndex: 1,
		itemsPerPage: 1,
		Resources: [entry],
	});

	return new Map<string, object>([
		['/serviceproviderconfig', configuration],
		['/schemas', list(schemaEntry)],
		[`/schemas/${SCIM_USER.toLowerCase()}`, schemaEntry],
		['/resourcetypes', list(resourceType)],
		['/resourcetypes/user', resourceType],
	]);
}

export function createScimHandler(options: {
	readonly appUrl: string;
	readonly accounts: AccountStore;
	readonly definition: AccountDirectoryDefinition;
	readonly events: AuthEvents;
}): BusinessRouteHandler & { readonly openApi: OpenApiRouteMap } {
	const { accounts, definition, appUrl, events } = options;

	const { user: User } = definition.models;

	const discovery = scimDiscovery(appUrl);

	function profile(row: Row): ScimProfile {
		return {
			userName: row.user_name,
			externalId: row.external_id,
			email: accounts.revealEmail(row.email),
			emailType: row.email_type,
			name: row.name,
			displayName: row.display_name,
			active: row.is_active,
		};
	}

	function resource(row: Row) {
		const data = profile(row);

		const attributes = {
			schemas: [SCIM_USER],
			id: row.id,
			userName: data.userName,
			active: data.active,
			...(data.externalId === null ? {} : { externalId: data.externalId }),
			name: {
				...data.name,
				formatted:
					data.name.formatted ??
					([data.name.givenName, data.name.familyName].filter(Boolean).join(' ') ||
						scimDisplayName(data)),
			},
			displayName: scimDisplayName(data),
			emails: [
				{
					value: data.email,
					primary: true,
					...(data.emailType === null ? {} : { type: data.emailType }),
				},
			],
		};

		const meta = {
			resourceType: 'User',
			location: new URL(`${ROOT}/Users/${row.id}`, appUrl).href,
			created: new Date(row.created_at).toISOString(),
			lastModified: new Date(row.updated_at).toISOString(),
		};

		return { ...attributes, meta: { ...meta, version: scimTag({ ...attributes, meta }) } };
	}

	function resourceResponse(request: Request, row: Row, status = 200) {
		const data = resource(row);

		const headers = {
			etag: data.meta.version,
			location: data.meta.location,
			'cache-control': 'no-store',
		};

		if (
			(request.method === 'GET' || request.method === 'HEAD') &&
			scimTagMatches(request.headers.get('if-none-match'), data.meta.version)
		) {
			return new Response(null, { status: 304, headers });
		}

		return scimJson(data, status, headers);
	}

	async function find(
		db: SelectedSession,
		tenantId: number,
		id: string,
		lock = false,
	): Promise<Row> {
		const [row] = await db.execute<Row>({
			text: `${SCIM_SELECT} ${SCIM_JOIN} AND p.id = $2${lock ? ' FOR UPDATE OF u, p' : ''}`,
			params: [tenantId, id],
		});

		if (!row) {
			throw NOT_FOUND;
		}

		return row;
	}

	async function list(url: URL, ports: BusinessRequestPorts): Promise<Response> {
		const query = scimFilter(url.searchParams.get('filter'));

		const { startIndex, count } = scimPage(url);

		const params: (number | string)[] = [ports.established.tenant.id];

		let filter = '';

		if (query) {
			switch (query.attribute) {
				case 'username':
					filter = ' AND p.user_name_key = $2';
					params.push(query.value.toLowerCase());
					break;
				case 'externalid':
					filter = ' AND p.external_id = $2';
					params.push(query.value);
					break;
				case 'emails.value':
					filter = ' AND u.email_lookup = $2';
					params.push(accounts.emailIdentifier(query.value));
					break;
				case 'id':
					if (UUID.test(query.value)) {
						filter = ' AND p.id = $2';
						params.push(query.value);
					} else {
						filter = ' AND FALSE';
					}

					break;
			}
		}

		const [total] = await ports.database.execute<{ total: string }>({
			text: `SELECT count(*) AS total ${SCIM_JOIN}${filter}`,
			params,
		});

		const totalResults = Number(total?.total ?? 0);

		const rows =
			count === 0 || startIndex > totalResults
				? []
				: await ports.database.execute<Row>({
						text: `${SCIM_SELECT} ${SCIM_JOIN}${filter} ORDER BY p.id OFFSET $${params.length + 1} LIMIT $${params.length + 2}`,
						params: [...params, startIndex - 1, count],
					});

		return scimJson({
			schemas: [SCIM_LIST],
			totalResults,
			startIndex,
			itemsPerPage: rows.length,
			Resources: rows.map(resource),
		});
	}

	async function create(request: Request, ports: BusinessRequestPorts): Promise<Response> {
		const data = readScimProfile(await readScimBody(request, SCIM_USER));

		const id = crypto.randomUUID();

		const tenantId = ports.established.tenant.id;

		return ports.database.transaction(async (database) => {
			const user = await database.model(User).create(
				{ name: scimDisplayName(data) },
				{
					...accounts.emailColumns(data.email),
					password: '',
					is_admin: false,
					is_active: data.active,
					tenant_id: tenantId,
				},
			);

			const userId = Number(user.get('id'));

			if (definition.rls) {
				await database.execute({
					text: "INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'member', 'active') ON CONFLICT (tenant_id, user_id) DO NOTHING",
					params: [tenantId, userId],
				});
			}

			await database.execute({
				text: `INSERT INTO auth_scim_profiles (id, tenant_id, user_id, user_name, user_name_key, external_id, name, display_name, email_type)
				VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
				params: [
					id,
					tenantId,
					userId,
					data.userName,
					data.userName.toLowerCase(),
					data.externalId,
					data.name,
					data.displayName,
					data.emailType,
				],
			});
			recordAuthEventAfterCommit(database, events, 'provisioning', 'success', 'scim');

			return resourceResponse(request, await find(database, tenantId, id), 201);
		});
	}

	async function update(
		request: Request,
		ports: BusinessRequestPorts,
		id: string,
	): Promise<Response> {
		const { method } = request;

		const body =
			method === 'DELETE'
				? null
				: await readScimBody(request, method === 'PATCH' ? SCIM_PATCH : SCIM_USER);

		const tenantId = ports.established.tenant.id;

		return ports.database.transaction(async (database) => {
			const row = await find(database, tenantId, id, true);

			const condition = request.headers.get('if-match');

			if (condition !== null && !scimTagMatches(condition, resource(row).meta.version)) {
				throw new ScimProblem(412, 'The resource has changed.');
			}

			if (body?.id !== undefined && body.id !== id) {
				throw new ScimProblem(400, 'id is read-only.', 'mutability');
			}

			const original = profile(row);

			const next =
				body === null
					? { ...original, active: false }
					: method === 'PATCH'
						? patchScimProfile(body, id, original)
						: readScimProfile(body, original);

			const emailChanged = next.email !== original.email;

			const activeChanged = next.active !== original.active;

			const user = await database.model(User).findOrFail(row.user_id);

			await user
				.mergeAttributes({
					name: scimDisplayName(next),
					is_active: next.active,
					...(emailChanged
						? { ...accounts.emailColumns(next.email), email_verified_at: null }
						: {}),
				})
				.save();

			if (body === null || activeChanged || emailChanged) {
				if (definition.rls) {
					await revokeScimCredentials(ports.policy, database, row.user_id);
				} else {
					await revokeUserSessions(database, row.user_id);
				}
			}

			if (body === null) {
				await database.execute({
					text: 'UPDATE auth_scim_profiles SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1 AND tenant_id = $2',
					params: [id, tenantId],
				});
				recordAuthEventAfterCommit(database, events, 'account-deletion', 'success', 'scim');

				return new Response(null, { status: 204 });
			}

			if (emailChanged) {
				recordAuthEventAfterCommit(database, events, 'account-email-change', 'success', 'scim');
			}

			if (activeChanged) {
				recordAuthEventAfterCommit(
					database,
					events,
					next.active ? 'account-reactivation' : 'account-suspension',
					'success',
					'scim',
				);
			}

			await database.execute({
				text: `UPDATE auth_scim_profiles SET user_name = $3, user_name_key = $4, external_id = $5,
				name = $6::jsonb, display_name = $7, email_type = $8, updated_at = CURRENT_TIMESTAMP
				WHERE id = $1 AND tenant_id = $2 AND (user_name, user_name_key, external_id, name, display_name, email_type)
				IS DISTINCT FROM ($3, $4, $5, $6::jsonb, $7, $8)`,
				params: [
					id,
					tenantId,
					next.userName,
					next.userName.toLowerCase(),
					next.externalId,
					next.name,
					next.displayName,
					next.emailType,
				],
			});

			return resourceResponse(request, await find(database, tenantId, id));
		});
	}

	const dispatch: BusinessRouteHandler = async (request, ports) => {
		try {
			const url = new URL(request.url);

			let path: string;

			try {
				path = decodeURIComponent(url.pathname.slice(ROOT.length)).replace(/\/$/u, '');
			} catch {
				throw new ScimProblem(400, 'Invalid resource path.', 'invalidPath');
			}
			const method = request.method;

			const read = method === 'GET' || method === 'HEAD';

			const discovered = discovery.get(path.toLowerCase());

			if (discovered) {
				return read ? scimJson(discovered) : methodNotAllowed('GET, HEAD');
			}

			if (path.toLowerCase() === '/users') {
				if (read) {
					return await list(url, ports);
				}

				return method === 'POST'
					? await create(request, ports)
					: methodNotAllowed('GET, HEAD, POST');
			}

			const id = /^\/users\/([^/]+)$/iu.exec(path)?.[1];

			if (!id || !UUID.test(id)) {
				throw NOT_FOUND;
			}

			if (read) {
				return resourceResponse(
					request,
					await find(ports.database, ports.established.tenant.id, id),
				);
			}

			return method === 'DELETE' || method === 'PATCH' || method === 'PUT'
				? await update(request, ports, id)
				: methodNotAllowed('GET, HEAD, PUT, PATCH, DELETE');
		} catch (error) {
			if (error instanceof ScimProblem) {
				return scimError(error.status, error.message, error.scimType);
			}

			if (isUniqueConstraintError(error)) {
				return scimError(409, 'A supplied identifier is unavailable.', 'uniqueness');
			}

			events.record('provisioning', 'unavailable', 'scim');

			// Only an unavailable database is worth a provider's retry; the rest is for an operator.
			const unavailable = mapRequestError(error).status === 503;

			const detail = unavailable
				? 'Provisioning is temporarily unavailable.'
				: 'Provisioning failed.';

			const failure = new HttpError(unavailable ? 503 : 500, detail);

			logServerError(error, failure);

			return scimError(failure.status, detail);
		}
	};

	return Object.assign(dispatch, { openApi: scimOpenApi });
}
