import { admitQueueMessage, snapshotQueueJobEnvelope } from '/home/user/strata/src/core/queue/jobRunner';
for (const depth of [1000, 5000, 20000, 100000]) {
	const raw = `{"name":"report","payload":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}`;
	const admission = admitQueueMessage(raw);
	if (!('envelope' in admission)) { console.log(depth, 'quarantined'); continue; }
	try { snapshotQueueJobEnvelope(admission.envelope); console.log(depth, 'admitted, snapshot ok'); }
	catch (e) { console.log(depth, 'admitted, snapshot throws', (e as Error).name, (e as Error).message); }
}
