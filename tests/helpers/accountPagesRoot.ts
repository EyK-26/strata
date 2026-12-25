import { join } from 'node:path';

/** An application directory holding every account page, for compositions that boot account routes. */
export const ACCOUNT_PAGES_ROOT = join(import.meta.dir, '../fixtures/reactPages');
