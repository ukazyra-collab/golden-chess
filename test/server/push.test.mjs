// Push notifications through the stores (supabase/functions/push/send.js), with stand-ins for Apple's APNs and Google's
// FCM: the provider token Apple checks (ES256, the team's key), the service account's sign-in at Google (RS256), what
// each store answers for a phone that is there, gone or not reachable, the message in the player's language.
// Run: node test/server/push.test.mjs
import { appleConfig, appleJwt, applePayload, sendApple, googleConfig, googleJwt, googleAccess, googleMessage, sendGoogle, messageFor, checkMessage } from '../../supabase/functions/push/send.js';

let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL ' + name, extra === undefined ? '' : JSON.stringify(extra)); } };
const subtle = globalThis.crypto.subtle;
const pem = (der, label) => '-----BEGIN ' + label + '-----\n' + Buffer.from(der).toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END ' + label + '-----\n';
const unb64u = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const part = (jwt, i) => JSON.parse(unb64u(jwt.split('.')[i]).toString());

// ---- Apple
const ec = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const p8 = pem(await subtle.exportKey('pkcs8', ec.privateKey), 'PRIVATE KEY');
check('apple: no key, no Apple', appleConfig({}) === null);
check('apple: a key id must look like one', appleConfig({ APNS_KEY: p8, APNS_KEY_ID: 'abc', APNS_TEAM_ID: 'ABCDE12345' }) === null);
const A = appleConfig({ APNS_KEY: p8, APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_HOST: 'https://apns.test' });
check('apple: the key, its id, the team, the app', A && A.keyId === 'KEY1234567' && A.teamId === 'TEAM123456' && A.topic === 'com.kozyramedia.goldenchess', A && { ...A, key: '…' });
const A2 = appleConfig({ APNS_KEY: p8.replace(/\n/g, '\\n'), APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456' });
check('apple: a key pasted on one line (\\n) works too', A2 && (await appleJwt(A2, 1000)).split('.').length === 3);
const jwt = await appleJwt(A, 1763200000);
const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, ec.publicKey, unb64u(jwt.split('.')[2]), new TextEncoder().encode(jwt.split('.').slice(0, 2).join('.')));
check('apple: the provider token is ES256, signed by the team\'s key, kid and team in it', ok && part(jwt, 0).alg === 'ES256' && part(jwt, 0).kid === 'KEY1234567' && part(jwt, 1).iss === 'TEAM123456' && part(jwt, 1).iat === 1763200000, [part(jwt, 0), part(jwt, 1)]);
const m = { title: 'Your daily puzzle', body: 'Mate in two', go: 'learn', kind: 'owner' };
check('apple: the alert, the sound, where a tap goes', JSON.stringify(applePayload(m)) === JSON.stringify({ aps: { alert: { title: 'Your daily puzzle', body: 'Mate in two' }, sound: 'default' }, go: 'learn', kind: 'owner' }));
const seen = [];
const apns = (status, reason) => async (url, o) => { seen.push({ url, o }); return new Response(reason ? JSON.stringify({ reason }) : '', { status }); };
check('apple: 200 is sent', (await sendApple(apns(200), A, jwt, 'tok1', m)) === 'sent');
const h = seen[0].o.headers;
check('apple: to the phone\'s address, with the token, the app and an alert', seen[0].url === 'https://apns.test/3/device/tok1' && h.authorization === 'bearer ' + jwt && h['apns-topic'] === 'com.kozyramedia.goldenchess' && h['apns-push-type'] === 'alert', [seen[0].url, h]);
check('apple: 410 is gone', (await sendApple(apns(410, 'Unregistered'), A, jwt, 't', m)) === 'gone');
check('apple: a bad address is gone', (await sendApple(apns(400, 'BadDeviceToken'), A, jwt, 't', m)) === 'gone');
check('apple: a bad token of ours is a failure, not a gone phone', (await sendApple(apns(403, 'InvalidProviderToken'), A, jwt, 't', m)) === 'fail:403:InvalidProviderToken');
check('apple: Apple down is a failure', (await sendApple(apns(503), A, jwt, 't', m)) === 'fail:503');

// ---- Google
const rsa = await subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const sa = { type: 'service_account', project_id: 'golden-chess-512108', client_email: 'push@golden-chess-512108.iam.gserviceaccount.com', private_key: pem(await subtle.exportKey('pkcs8', rsa.privateKey), 'PRIVATE KEY'), token_uri: 'https://oauth.test/token' };
check('google: no key file, no Google', googleConfig({}) === null && googleConfig({ FCM_SERVICE_ACCOUNT: '{"x":1}' }) === null);
const G = googleConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify(sa), FCM_API_URL: 'https://fcm.test' });
check('google: the account, its project', G && G.email === sa.client_email && G.project === 'golden-chess-512108' && G.tokenUrl === 'https://oauth.test/token', G && { ...G, key: '…' });
const gj = await googleJwt(G, 1763200000);
const gok = await subtle.verify('RSASSA-PKCS1-v1_5', rsa.publicKey, unb64u(gj.split('.')[2]), new TextEncoder().encode(gj.split('.').slice(0, 2).join('.')));
check('google: the sign-in JWT: RS256, the messaging scope, an hour', gok && part(gj, 1).scope === 'https://www.googleapis.com/auth/firebase.messaging' && part(gj, 1).aud === 'https://oauth.test/token' && part(gj, 1).exp - part(gj, 1).iat === 3600, part(gj, 1));
let asked = null;
const access = await googleAccess(async (url, o) => { asked = { url, body: o.body }; return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3599 }), { status: 200 }); }, G, 1763200000);
check('google: the JWT is exchanged for an access token', access === 'ya29.test' && asked.url === 'https://oauth.test/token' && /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=ey/.test(asked.body), asked);
let thrown = '';
try { await googleAccess(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }), G, 1); } catch (e) { thrown = String(e.message); }
check('google: a refused sign-in says so', /fcm_auth 400 invalid_grant/.test(thrown), thrown);
check('google: the message: notification, where a tap goes, the app\'s icon', JSON.stringify(googleMessage('t1', m)) === JSON.stringify({ message: { token: 't1', notification: { title: 'Your daily puzzle', body: 'Mate in two' }, data: { go: 'learn', kind: 'owner' }, android: { priority: 'HIGH', notification: { icon: 'ic_stat_joker', color: '#F0B941' } } } }));
const gseen = [];
const fcm = (status, body) => async (url, o) => { gseen.push({ url, o }); return new Response(body ? JSON.stringify(body) : '{}', { status }); };
check('google: 200 is sent', (await sendGoogle(fcm(200, { name: 'projects/x/messages/1' }), G, 'ya29.test', 't1', m)) === 'sent');
check('google: to the project, with the access token', gseen[0].url === 'https://fcm.test/v1/projects/golden-chess-512108/messages:send' && gseen[0].o.headers.authorization === 'Bearer ya29.test', gseen[0].url);
check('google: UNREGISTERED is gone', (await sendGoogle(fcm(404, { error: { code: 404, status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }), G, 'a', 't', m)) === 'gone');
check('google: a bad address is gone', (await sendGoogle(fcm(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' } }), G, 'a', 't', m)) === 'gone');
check('google: other refusals are failures', (await sendGoogle(fcm(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'SenderId mismatch' } }), G, 'a', 't', m)) === 'fail:403:PERMISSION_DENIED');
check('google: Google down is a failure', (await sendGoogle(fcm(503), G, 'a', 't', m)) === 'fail:503');

// ---- the owner's message
const msg = { en: { title: 'New: daily puzzles', body: 'One a day' }, ru: { title: 'Новое: задача дня', body: 'Одна в день' }, go: 'learn' };
check('message: in the player\'s language', messageFor(msg, 'ru').title === 'Новое: задача дня' && messageFor(msg, 'ru').go === 'learn');
check('message: English when there is none for theirs', messageFor(msg, 'de').title === 'New: daily puzzles' && messageFor({ en: msg.en }, 'ru').title === 'New: daily puzzles');
check('message: a good one passes', checkMessage(msg) === null);
check('message: an English title is a must', checkMessage({ ru: msg.ru }) === 'en_title' && checkMessage({ en: { title: ' ' } }) === 'en_title');
check('message: short enough for a phone', checkMessage({ en: { title: 'x'.repeat(81) } }) === 'en_text' && checkMessage({ en: { title: 'ok', body: 'x'.repeat(241) } }) === 'en_text');
check('message: a tap goes to a tab of the app only', checkMessage({ en: { title: 'ok' }, go: 'https://evil.test' }) === 'go' && checkMessage({ en: { title: 'ok' }, go: 'play' }) === null);

console.log(`push: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
