import type { EstablishedDatabasePolicy } from '../../src/core/contracts/persistence';

type Assert<T extends true> = T;

export type WorkspacePolicyRemainsAvailable = Assert<
	{ kind: 'workspace'; workspaceId: number } extends EstablishedDatabasePolicy ? true : false
>;

export type IdentifierPolicyRemainsAvailable = Assert<
	{ kind: 'identifier'; identifier: string | number } extends EstablishedDatabasePolicy
		? true
		: false
>;

export type UnboundedPolicyIsNotAvailable = Assert<
	{ kind: 'bypass' } extends EstablishedDatabasePolicy ? false : true
>;
