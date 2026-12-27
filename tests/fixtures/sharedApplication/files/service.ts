import { MAIL_TOKEN } from '#core/contracts/serviceTokens';
import { valueService } from '#core/contracts/services';

import { visit } from '../visit';

visit('service', { services: [valueService(MAIL_TOKEN, { send: async () => {} })] });
