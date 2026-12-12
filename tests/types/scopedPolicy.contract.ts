import type { IdentityPolicyMode } from '../../src/bootstrap/persistenceContracts';
import type { EstablishedDatabasePolicy } from '../../src/core/contracts/persistence';

type Assert<T extends true> = T;

export type TenantPolicyRemainsAvailable = Assert<
	{ kind: 'tenant'; tenantId: number } extends EstablishedDatabasePolicy ? true : false
>;

export type IdentifierPolicyRemainsAvailable = Assert<
	{ kind: 'identifier'; identifier: string | number } extends EstablishedDatabasePolicy
		? true
		: false
>;

export type UnboundedPolicyIsNotAvailable = Assert<
	{ kind: 'bypass' } extends EstablishedDatabasePolicy ? false : true
>;

export type HttpIdentityPolicyIsIdentifierOnly = Assert<
	IdentityPolicyMode extends 'identifier' ? true : false
>;
