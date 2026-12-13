import { hashPassword } from '../../core/auth/password';
import { hashApiToken, resolveTokenPepper } from '../../core/auth/tokenHash';
import { TEST_ADMIN_API_TOKEN, TEST_MEMBER_API_TOKEN } from '../../domain/auth';

import type { Seeder } from './types';

const seeder: Seeder = {
	name: '0002_seed_users',
	async run(db) {
		const pepper = resolveTokenPepper(process.env);

		const adminPasswordHash = await hashPassword('password');

		const memberPasswordHash = await hashPassword('password');

		await db.unsafe(
			`
      INSERT INTO users (id, name, email, email_lookup, role, tenant_id, password_hash, current_organization_id)
      VALUES
        (1, 'Admin User', 'admin@strata.test', 'admin@strata.test', 'admin', 1, $1, 1),
        (2, 'Member User', 'member@strata.test', 'member@strata.test', 'member', 1, $2, 1)
      ON CONFLICT (id) DO UPDATE SET
        password_hash = EXCLUDED.password_hash,
        email_lookup = EXCLUDED.email_lookup,
        role = EXCLUDED.role,
        tenant_id = EXCLUDED.tenant_id,
        current_organization_id = COALESCE(users.current_organization_id, EXCLUDED.current_organization_id)
    `,
			[adminPasswordHash, memberPasswordHash],
		);
		await db.unsafe(
			`
      SELECT setval(
        pg_get_serial_sequence('users', 'id'),
        (SELECT COALESCE(MAX(id), 1) FROM users)
      )
    `,
			[],
		);

		const adminToken = process.env.ADMIN_API_TOKEN ?? TEST_ADMIN_API_TOKEN;

		const memberToken = process.env.MEMBER_API_TOKEN ?? TEST_MEMBER_API_TOKEN;

		await db.unsafe(
			`
      INSERT INTO api_token (user_id, name, token_hash, abilities)
      VALUES
        (1, 'admin', $1, '["*"]'::jsonb),
        (2, 'member', $2, '["profile:read","auth:tokens:read","auth:tokens:write","auth:tokens:delete"]'::jsonb)
      ON CONFLICT (token_hash) DO NOTHING
    `,
			[hashApiToken(adminToken, pepper), hashApiToken(memberToken, pepper)],
		);

		await db.unsafe(
			`
      INSERT INTO organization_member (organization_id, user_id, role)
      VALUES
        (1, 1, 'owner'),
        (1, 2, 'admin')
      ON CONFLICT (organization_id, user_id) DO UPDATE SET
        role = EXCLUDED.role
    `,
			[],
		);
	},
};

export default seeder;
