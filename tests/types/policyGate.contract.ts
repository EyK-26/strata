import {
	definePolicies,
	Policy,
	type PolicyDecision,
	PolicyGate,
	policyResource,
	recordPolicy,
} from '@getstrata/core/auth/policy';
import {
	type RouteModelBindingPorts,
	securedBindRouteModel,
} from '@getstrata/core/http/securedRouteModelBinding';

/** Compiled contracts; not executed. */
import type { HttpKernel } from '../../src/bootstrap/httpKernel';

class DocumentPolicy extends Policy {
	readonly label = 'documents';
	async edit(actor: { id: string }, document: { owner: string }): Promise<boolean> {
		return actor.id === document.owner;
	}
}

export function policyContracts() {
	const gate = new PolicyGate({ documents: new DocumentPolicy() });

	gate.register('documents', new DocumentPolicy());
	const decision: Promise<boolean> = gate.allows(
		'documents',
		'edit',
		{ id: 'actor' },
		{ owner: 'actor' },
	);

	const authorized: Promise<void> = gate.authorize(
		'documents',
		'edit',
		{ id: 'actor' },
		{ owner: 'actor' },
	);

	const sync: PolicyDecision = true;

	const asyncDecision: PolicyDecision = Promise.resolve(false);

	void [decision, authorized, sync, asyncDecision];
	// @ts-expect-error Unknown resource.
	gate.register('other', new DocumentPolicy());
	// @ts-expect-error Unknown action.
	gate.allows('documents', 'destroy', { id: 'actor' });
	// @ts-expect-error Non-decision property.
	gate.allows('documents', 'label', { id: 'actor' });
	// @ts-expect-error Wrong actor type.
	gate.allows('documents', 'edit', { id: 1 }, { owner: 'actor' });
	// @ts-expect-error Missing required resource argument.
	gate.allows('documents', 'edit', { id: 'actor' });
	// @ts-expect-error Wrong resource type.
	gate.authorize('documents', 'edit', { id: 'actor' }, { owner: 1 });
	// @ts-expect-error Actor must be passed explicitly, even for base policies.
	new PolicyGate().allows('documents', 'view');
}

export function localPolicyResourceContracts() {
	const policies = definePolicies({ documents: new DocumentPolicy() });

	const resource: 'documents' = policyResource(policies, 'documents');

	const gate = new PolicyGate(policies);

	gate.allows(resource, 'edit', { id: 'actor' }, { owner: 'actor' });
	// @ts-expect-error Resource names are checked against this local policy map.
	policyResource(policies, 'document');
	// @ts-expect-error Policy maps contain policy instances, not arbitrary services.
	definePolicies({ invalid: {} });
	// @ts-expect-error The registration map is immutable.
	policies.documents = new DocumentPolicy();
}

export function recordPolicyContracts(ports: RouteModelBindingPorts) {
	const policies = definePolicies({ documents: new DocumentPolicy() });

	const edit = recordPolicy(policies, 'documents', 'edit');

	securedBindRouteModel(
		'id',
		async () => ({ owner: 'writer' }),
		edit,
		() => new Response(),
		ports,
	);
	securedBindRouteModel(
		'id',
		async () => ({ id: 1 }),
		// @ts-expect-error The registered action expects a loaded document.
		edit,
		() => new Response(),
		ports,
	);
	// @ts-expect-error Collection actions are declared through routePolicy.
	recordPolicy(policies, 'documents', 'viewAny');
	// @ts-expect-error Only actions on the registered DocumentPolicy are accepted.
	recordPolicy(policies, 'documents', 'archive');
}

export function kernelRecordPolicyContracts(kernel: HttpKernel) {
	const policies = definePolicies({ documents: new DocumentPolicy() });

	const edit = recordPolicy(policies, 'documents', 'edit');

	const findWrongModel = async () => ({ id: 1 });

	const respond = () => new Response();

	// @ts-expect-error The resolver must return a record accepted by the policy.
	kernel.bindModel('id', findWrongModel, edit, respond);
}
