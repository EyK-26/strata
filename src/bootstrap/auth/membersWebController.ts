/** The browser page at `/members`: a workspace's members and open invitations. */
import { HttpError, ValidationError } from '#core/errors/http';
import { flashResponse } from '#core/http/flashSession';
import { sourcePage } from '#core/http/formState';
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

		const query = new URL(request.url).searchParams;

		const members = await workflows.workspaceMembers(ports, query.get('membersAfter'));

		const invitations = await workflows.workspaceInvitations(
			ports,
			user,
			query.get('invitationsAfter'),
		);

		return this.show(
			'members',
			{
				members: members.page,
				invitations: invitations.page,
				// The links to the next pages: null on the last one.
				moreMembers: members.next && `/members?membersAfter=${members.next}`,
				moreInvitations: invitations.next && `/members?invitationsAfter=${invitations.next}`,
				viewerId: user.id,
				// Only an owner changes roles and manages administrators.
				owner: ports.established.workspaceMembershipRole === 'owner',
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

		const page = sourcePage(request);

		return flashResponse(
			// Back to the hundred members or invitations that the form was among.
			redirectResponse(page?.startsWith('/members?') ? page : '/members'),
			{ level: 'success', message: DONE[command.action] },
			this.authServices.flash,
		);
	};
}
