/** Compiled in source and installed consumers; never executed. */

import {
	CORE_EXECUTION_OPERATIONS_TOKEN,
	CORE_EXECUTION_OPERATIONS_TOKEN as RootOperations,
	type ExecutionOperations,
	type ExecutionOperations as RootCapability,
} from '#core/contracts/executionOperations';
import { service } from '#core/contracts/services';
import { createServiceToken, type ServiceToken } from '#core/contracts/token';
import { conditionalJsonResponse, type JsonResponsePolicy } from '#core/http/conditionalResponse';
import type { CommandScope, ExecutionTaskOutcome } from '#core/runtime/application';

export function operationContracts(scope: CommandScope, policy: JsonResponsePolicy) {
	const operations: ExecutionOperations = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);

	const root: RootCapability = scope.resolve(RootOperations);

	const token: ServiceToken<ExecutionOperations> = RootOperations;

	const value: Promise<number> = operations.operation(() => 7);

	const asyncValue: Promise<string> = operations.operation(async () => 'text');

	operations.assertActive();
	void [root, token, value, asyncValue];
	const sameOperation = operations.operation;

	const sameAssertion = operations.assertActive;

	// @ts-expect-error Operations preserve their readonly kernel-owned method identity.
	operations.operation = sameOperation;
	// @ts-expect-error Active assertion method identity is readonly too.
	operations.assertActive = sameAssertion;
	// @ts-expect-error Operation work is required.
	operations.operation();
	// @ts-expect-error Work must be callable.
	operations.operation(1);
	// @ts-expect-error Operations expose no implicit new CommandScope argument.
	operations.operation((child: CommandScope) => child);
	// @ts-expect-error Explicit body payload must match the callback result.
	operations.operation<string>(() => 7);
	// @ts-expect-error Operation observes own body value; it is not a spawn subtree outcome.
	const outcome: Promise<ExecutionTaskOutcome<number>> = operations.operation(() => 7);

	void outcome;
	// @ts-expect-error There is no operation timeout/detached/options overload.
	operations.operation(() => 7, { detached: true });
	// @ts-expect-error Capability does not expose universal resolution.
	operations.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);
	// @ts-expect-error Capability does not expose resource acquisition.
	operations.acquire({ name: 'hidden', open: () => ({ ok: true, value: 1 }), close() {} });
	// @ts-expect-error Canonical token remains invariant in payload type.
	const widened: ServiceToken<ExecutionOperations | number> = CORE_EXECUTION_OPERATIONS_TOKEN;

	void widened;
	const Dependency = createServiceToken<ExecutionOperations>('operations dependency');

	service(Dependency, {
		lifetime: 'execution',
		dependencies: [CORE_EXECUTION_OPERATIONS_TOKEN],
		create: (capability) => capability,
	});
	// @ts-expect-error Policy is immutable at its API boundary.
	policy.etagEnabled = false;
	conditionalJsonResponse(undefined, {}, policy, { status: 201 });
	// @ts-expect-error Canonical response path cannot omit explicit policy.
	conditionalJsonResponse(undefined, {});
	// @ts-expect-error A third-position response init cannot replace the explicit policy.
	conditionalJsonResponse(undefined, {}, { status: 201 });
}
