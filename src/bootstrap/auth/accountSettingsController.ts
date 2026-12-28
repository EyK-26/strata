/** The browser page at `/account`: the signed-in account's name, address and password. */
import { ValidationError } from '#core/errors/http';
import { flashResponse } from '#core/http/flashSession';
import { parseFormBody } from '#core/http/parseFormBody';
import { normalizeFieldErrors } from '#core/http/webErrorResponse';
import { frameworkText } from '#core/language/language';
import { redirectResponse } from '#core/view/htmlResponse';

import type { BusinessRouteHandler } from '../persistenceContracts';

import {
	AccountPageController,
	type AccountRecords,
	type AccountViews,
	type Ports,
	type Refusal,
	validateFields,
} from './accountPageController';
import { parseAccountName, parseChangeEmail, parseChangePassword } from './accountRequests';
import type { AccountServices } from './accounts';

type AccountSettingsServices = Required<Pick<AccountServices, 'workflows' | 'flash'>> & {
	readonly accounts: AccountRecords;
};

const INCORRECT: Refusal = {
	errors: { current_password: 'That password is not correct.' },
	status: 422,
};

export class AccountSettingsController extends AccountPageController<AccountSettingsServices> {
	constructor(
		authServices: AccountSettingsServices,
		views: AccountViews,
		private readonly options: {
			readonly mfa?: boolean;
			/** A new address takes effect when the link mailed to it is opened. */
			readonly emailVerification?: boolean;
		} = {},
	) {
		super(authServices, views);
	}

	private async renderAccount(request: Request, ports: Ports, refusal: Refusal = {}) {
		const user = await ports.auth.requireUser(request);

		const record = await this.authServices.accounts.directory(ports).findByIdOrThrow(user.id);

		return this.show(
			'account',
			{
				name: record.name ?? '',
				email: record.email ?? '',
				// An account that signs in through a provider has none to prove itself with.
				hasPassword: Boolean(record.password),
				mfa: this.options.mfa === true,
			},
			{ request, title: 'Account', ...refusal },
		);
	}

	/** A refused password proof or address shows on the page; an unavailable throttle does not. */
	private async throttled(request: Request, ports: Ports, response: Response) {
		if (response.status !== 429) {
			return response;
		}

		const page = await this.renderAccount(request, ports, {
			errors: { form: 'Too many attempts. Try again later.' },
			status: 429,
		});

		const retry = response.headers.get('retry-after');

		if (retry) {
			page.headers.set('retry-after', retry);
		}

		return page;
	}

	private done(message: string, path = '/account') {
		return flashResponse(
			redirectResponse(path),
			{ level: 'success', message },
			this.authServices.flash,
		);
	}

	readonly showAccount: BusinessRouteHandler = (request, ports) =>
		this.renderAccount(request, ports);

	readonly changeName: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		const fields = await parseFormBody(request);

		const input = validateFields(fields, parseAccountName);

		if (!input.valid) {
			return this.renderAccount(request, ports, {
				errors: input.errors,
				old: { name: fields.name?.slice(0, 200) ?? '' },
				status: 422,
			});
		}

		await this.authServices.workflows.changeName(ports, user, input.data);

		return this.done('Your name is saved.');
	};

	readonly changeEmail: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		const fields = await parseFormBody(request);

		const old = { email: fields.email?.slice(0, 254) ?? '' };

		const input = validateFields(fields, parseChangeEmail);

		if (!input.valid) {
			return this.renderAccount(request, ports, { errors: input.errors, old, status: 422 });
		}

		let outcome: Awaited<ReturnType<AccountSettingsServices['workflows']['changeEmail']>>;

		try {
			outcome = await this.authServices.workflows.changeEmail(ports, request, user, {
				currentPassword: input.data.current_password,
				newEmail: input.data.email,
				...(this.options.emailVerification ? { verificationLink: '/email/verify' } : {}),
			});
		} catch (error) {
			if (!(error instanceof ValidationError)) {
				throw error;
			}

			return this.renderAccount(request, ports, {
				errors: normalizeFieldErrors(error.details),
				old,
				status: 422,
			});
		}

		switch (outcome.status) {
			case 'refused':
				return this.throttled(request, ports, outcome.response);
			case 'unconfirmed':
				return this.renderAccount(request, ports, { ...INCORRECT, old });
			case 'duplicate':
				return this.renderAccount(request, ports, {
					errors: { email: 'The address is already in use.' },
					old,
					status: 422,
				});
			case 'pending':
				return this.done(
					!user.emailVerifiedAt && input.data.email.trim().toLowerCase() === user.email
						? frameworkText('We mailed the link to :email again. Open it to confirm the address.', {
								email: user.email,
							})
						: frameworkText(
								'We mailed a link to :email. Open it to confirm the address; until then you keep the present one.',
								{ email: input.data.email },
							),
				);
			case 'unchanged':
				return this.done('That is your address already.');
			case 'changed':
				// The change ends every session, this one included.
				return this.done('Your email is changed. Sign in with it.', '/login');
		}
	};

	readonly changePassword: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		const fields = await parseFormBody(request);

		const input = validateFields(fields, parseChangePassword);

		if (!input.valid) {
			return this.renderAccount(request, ports, { errors: input.errors, status: 422 });
		}

		const outcome = await this.authServices.workflows.changePassword(ports, request, user, {
			currentPassword: input.data.current_password,
			newPassword: input.data.password,
		});

		switch (outcome.status) {
			case 'refused':
				return this.throttled(request, ports, outcome.response);
			case 'unconfirmed':
				return this.renderAccount(request, ports, INCORRECT);
			case 'changed':
				return this.done('Your password is changed. Sign in with it.', '/login');
		}
	};
}
