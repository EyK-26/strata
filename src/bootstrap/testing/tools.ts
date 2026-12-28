/** What a test boot hands to the harness: the parts of the application its helpers act through. */
import type { PersistenceInvocation } from '#core/contracts/persistence';
import type { SqlOutbox } from '#core/events/outbox/index';

import type { ApplicationAuthServices } from '../application/accountServices';
import type { AccountDirectoryDefinition } from '../auth/accountDirectory';
import type { AccountServices } from '../auth/accounts';
import type { DatabaseTenantResolver } from '../tenantResolution';
import type { HttpTransport } from '../web/server';

export interface TestTools {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
	/** The workspace-independent connection of an application with tenancy. */
	readonly operations?: PersistenceInvocation;
	readonly resolveTenant: DatabaseTenantResolver;
	readonly accounts?: AccountDirectoryDefinition;
	readonly auth: ApplicationAuthServices &
		Partial<Pick<AccountServices, 'accounts' | 'workflows' | 'session'>>;
	readonly outbox: Pick<SqlOutbox, 'processNext'>;
	/** Resolves once the account mail that requests left for later is sent. */
	readonly accountMailSent: () => Promise<void>;
	/** What answers the requests of the application, as its server is given it. */
	readonly http: () => HttpTransport;
}
