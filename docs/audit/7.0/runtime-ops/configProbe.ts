import { resolveHttpResponsePolicy } from '/home/user/strata/src/bootstrap/providers/config.ts';
import { resolveQueueConfig } from '/home/user/strata/src/core/queue/queueConfig.ts';
const show = (label: string, f: () => unknown) => { try { console.log(label, '->', JSON.stringify(f())); } catch (e) { console.log(label, '-> throws', (e as Error).message); } };
show('RATE_LIMIT_PER_MINUTE=-5', () => resolveHttpResponsePolicy({ RATE_LIMIT_PER_MINUTE: '-5' }).rateLimitPerMinute);
show('RATE_LIMIT_PER_MINUTE=12O (letter O)', () => resolveHttpResponsePolicy({ RATE_LIMIT_PER_MINUTE: '12O' }).rateLimitPerMinute);
show('TRUST_FORWARDED_FOR=1', () => resolveHttpResponsePolicy({ TRUST_FORWARDED_FOR: '1' }).trustForwardedFor);
show('MAX_REQUEST_BODY_BYTES=10mb', () => resolveHttpResponsePolicy({ MAX_REQUEST_BODY_BYTES: '10mb' }).maxBodyBytes);
show('QUEUE_DRIVER=Redis', () => resolveQueueConfig({ QUEUE_DRIVER: 'Redis' }));
show('QUEUE_MAX_ATTEMPTS=0', () => resolveQueueConfig({ QUEUE_MAX_ATTEMPTS: '0' }));
