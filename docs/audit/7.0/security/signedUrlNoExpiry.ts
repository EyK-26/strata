import { signedUrl, temporarySignedUrl, hasValidSignature } from '/home/user/strata/src/core/http/signedUrl';
const secret = 's'.repeat(40);
const permanent = signedUrl('/invites/accept', { invite: '42' }, secret);
console.log('signedUrl()          ', permanent, '-> valid?', hasValidSignature(`http://app.test${permanent}`, secret));
const temp = temporarySignedUrl('/invites/accept', 600, { invite: '42' }, secret);
console.log('temporarySignedUrl() ', temp.slice(0, 40) + '...', '-> valid?', hasValidSignature(`http://app.test${temp}`, secret));
