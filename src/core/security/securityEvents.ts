import { appLogger, type LogContext } from '@getstrata/core/logging/logger';

type AuthEventLogger = {
	info(message: string, context?: LogContext): void;
	warn(message: string, context?: LogContext): void;
};

const authActions = [
	'login',
	'logout',
	'password-reset',
	'email-verification',
	'mfa-enrollment',
	'mfa-disabled',
	'mfa-recovery-regenerated',
	'privilege-escalation',
	'account-claim',
	'account-email-change',
	'account-password-change',
	'account-suspension',
	'account-reactivation',
	'account-deletion',
	'provisioning',
] as const;

const authOutcomes = ['success', 'denied', 'challenge', 'rate-limited', 'unavailable'] as const;

const authMechanisms = [
	'password',
	'passkey',
	'basic',
	'mfa',
	'session',
	'signed-link',
	'saml',
	'github',
	'oidc',
	'scim',
] as const;

const enterpriseReasons = [
	'provider-unavailable',
	'provider-cancelled',
	'browser-state',
	'request-correlation',
	'provider-signature',
	'provider-claims',
	'provider-profile',
	'provider-response',
] as const;

type EnterpriseAuthReason = (typeof enterpriseReasons)[number];

type AuthEventAction = (typeof authActions)[number];

type AuthEventOutcome = (typeof authOutcomes)[number];

type AuthEventMechanism = (typeof authMechanisms)[number];

function writeEvent(logger: AuthEventLogger, level: 'info' | 'warn', event: LogContext): void {
	try {
		logger[level]('Security event', event);
	} catch {
		// Telemetry failures must never change an authentication decision or response.
	}
}

/** Application-owned authentication telemetry. Event payloads contain only fixed labels. */
class AuthEvents {
	private readonly basicRequests = new WeakSet<Request>();

	constructor(private readonly logger: AuthEventLogger = appLogger) {}

	record(
		action: AuthEventAction,
		outcome: AuthEventOutcome,
		mechanism?: AuthEventMechanism,
		reason?: EnterpriseAuthReason,
	): void {
		if (
			!authActions.includes(action) ||
			!authOutcomes.includes(outcome) ||
			(mechanism !== undefined && !authMechanisms.includes(mechanism))
		) {
			return;
		}

		const event =
			action === 'privilege-escalation' ? 'privilege_escalation_blocked' : `auth.${action}`;

		writeEvent(this.logger, outcome === 'success' || outcome === 'challenge' ? 'info' : 'warn', {
			event,
			outcome,
			...(mechanism === undefined ? {} : { mechanism }),
			...(reason && enterpriseReasons.includes(reason) ? { reason } : {}),
		});
	}

	recordBasic(request: Request, outcome: AuthEventOutcome): void {
		if (!this.basicRequests.has(request)) {
			this.basicRequests.add(request);
			this.record('login', outcome, 'basic');
		}
	}
}

export type { AuthEventAction, AuthEventLogger, AuthEventMechanism, AuthEventOutcome };
export { AuthEvents };
