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
	'privilege-escalation',
	'account-claim',
	'account-email-change',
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

type AuthEventAction = (typeof authActions)[number];

type AuthEventOutcome = (typeof authOutcomes)[number];

type AuthEventMechanism = (typeof authMechanisms)[number];

interface SecurityEventDetails {
	[key: string]: unknown;
}

function writeEvent(logger: AuthEventLogger, level: 'info' | 'warn', event: LogContext): void {
	try {
		logger[level]('Security event', event);
	} catch {
		// Telemetry failures must never change an authentication decision or response.
	}
}

/** Compatibility adapter for fixed event names. Legacy detail objects are not emitted. */
function logSecurityEvent(
	event: string,
	_details: SecurityEventDetails = {},
	logger: AuthEventLogger = appLogger,
): void {
	if (typeof event !== 'string' || !/^[a-z][a-z0-9._-]{0,95}$/i.test(event)) {
		return;
	}

	writeEvent(logger, 'warn', { event });
}

/** Application-owned authentication telemetry. Event payloads contain only fixed labels. */
class AuthEvents {
	private readonly basicRequests = new WeakSet<Request>();

	constructor(private readonly logger: AuthEventLogger = appLogger) {}

	record(action: AuthEventAction, outcome: AuthEventOutcome, mechanism?: AuthEventMechanism): void {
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
		});
	}

	recordBasic(request: Request, outcome: AuthEventOutcome): void {
		if (!this.basicRequests.has(request)) {
			this.basicRequests.add(request);
			this.record('login', outcome, 'basic');
		}
	}
}

export type {
	AuthEventAction,
	AuthEventLogger,
	AuthEventMechanism,
	AuthEventOutcome,
	SecurityEventDetails,
};
export { AuthEvents, logSecurityEvent };
