/** The browser page at `/members`: a workspace's members and open invitations. */
import { HttpError, ValidationError } from '#core/errors/http';
import { flashResponse } from '#core/http/flashSession';
import { parseFormBody } from '#core/http/parseFormBody';
import { normalizeFieldErrors } from '#core/http/webErrorResponse';
import type { FrameworkText } from '#core/language/translate';
import { redirectResponse } from '#core/view/htmlResponse';

import { parseWorkspaceChange, type WorkspaceCommand } from '../membershipService';
import type { BusinessRouteHandler } from '../persistenceContracts';

import { AccountPageController, type Ports, type Refusal } from './accountPageController';
import type { AccountServices } from './accounts';

type MembersServices = Required<Pick<AccountServices, 'workflows' | 'flash'>>;

/** What each change says once it is made. */
const DONE: Readonly<Record<WorkspaceCommand['action'], FrameworkText>> = {
	invite: 'Invitation recorded. The address gets a mail, at most one an hour.',
	revoke: 'Invitation withdrawn.',
	role: 'Role changed.',
	suspend: 'Member suspended.',
	resume: 'Member resumed.',
	remove: 'Member removed.',
};

/** A form posts text: a user id is a number to the command, as in JSON. */
function commandFields(fields: Readonly<Record<string, string>>) {
	const { userId } = fields;

	return userId !== undefined && /^[1-9][0-9]*$/.test(userId)
		? { ...fields, userId: Number(userId) }
		: fields;
}

export class MembersWebController extends AccountPageController<MembersServices> {
	private async renderMembers(request: Request, ports: Ports, refusal: Refusal = {}) {
		const user = await ports.auth.requireUser(request);

		const { workflows } = this.authServices;

		const members = await workflows.workspaceMembers(ports);

		const viewerId = user.id;

		return this.show(
			'members',
			{
				members,
				invitations: await workflows.workspaceInvitations(ports, user),
				viewerId,
				// Only an owner changes roles and manages administrators.
				owner: members.some(({ id, role }) => id === viewerId && role === 'owner'),
			},
			{ request, title: 'Members', ...refusal },
		);
	}

	readonly showMembers: BusinessRouteHandler = (request, ports) =>
		this.renderMembers(request, ports);

	readonly changeMember: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		const fields = await parseFormBody(request);

		let command: WorkspaceCommand;

		let changed: boolean | string;

		try {
			command = parseWorkspaceChange(commandFields(fields));
			changed = await this.authServices.workflows.changeWorkspaceMembership(ports, user, command, {
				linkToPage: true,
			});
		} catch (error) {
			if (!(error instanceof HttpError) || error.status >= 500) {
				throw error;
			}

			const errors = error instanceof ValidationError ? normalizeFieldErrors(error.details) : {};

			return this.renderMembers(request, ports, {
				errors: Object.keys(errors).length ? errors : { form: error.message },
				// The other forms have nothing to restore.
				...(fields.action === 'invite'
					? {
							old: {
								email: fields.email?.slice(0, 254) ?? '',
								role: fields.role === 'admin' ? 'admin' : 'member',
							},
						}
					: {}),
				status: error.status,
			});
		}

		// Every invitation answers alike, so it reveals nothing about which emails have accounts.
		if (command.action !== 'invite' && !changed) {
			return this.renderMembers(request, ports, {
				errors: { form: 'No applicable membership change.' },
				status: 404,
			});
		}

		return flashResponse(
			redirectResponse('/members'),
			{ level: 'success', message: DONE[command.action] },
			this.authServices.flash,
		);
	};
}
