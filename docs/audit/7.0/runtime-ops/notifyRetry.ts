// Proof: channels run sequentially with no per-channel record; when a later channel fails
// inside a retried job, earlier channels are delivered again on each attempt.
import { createNotificationDispatcher } from '/home/user/strata/src/core/notifications/dispatcher.ts';
import { Notification } from '/home/user/strata/src/core/notifications/notification.ts';
let mails = 0, smsAttempts = 0;
const dispatcher = createNotificationDispatcher({ send: async () => { mails++; } }, undefined, {
	sms: { send: async () => { smsAttempts++; throw new Error('SMS provider 503'); } },
});
class InvoicePaid extends Notification {
	via() { return ['mail', 'sms']; }
	toMail() { return { subject: 'Invoice paid', body: 'Thanks' }; }
}
const user = { getNotificationKey: () => 1, routeNotificationFor: (c: string) => (c === 'mail' ? 'a@example.com' : '+100') };
for (let attempt = 1; attempt <= 3; attempt++) await dispatcher.send(user, new InvoicePaid()).catch(() => {}); // QUEUE_MAX_ATTEMPTS=3
console.log(`after 3 job attempts: emails sent=${mails}, sms attempts=${smsAttempts}`);
