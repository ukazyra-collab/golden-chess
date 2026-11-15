// Push notifications through the two stores, without their SDKs: Apple's APNs (token auth: a JWT the team's .p8 key
// signs, ES256) and Google's FCM HTTP v1 (a service account's OAuth token, its JWT signed RS256). Plain functions: the
// caller hands in the keys, the clock and fetch, so the tests stand in for both stores (test/server/push.test.mjs).

const enc = new TextEncoder();
const b64u = (buf) => { let s = ''; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const pemDer = (pem) => Uint8Array.from(atob(String(pem).replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));

// ---- Apple: the key (the .p8 file's text), its id, the team, the app (topic); production unless told otherwise
export function appleConfig(env) {
  const key = String(env.APNS_KEY || ''), keyId = String(env.APNS_KEY_ID || '').trim(), teamId = String(env.APNS_TEAM_ID || '').trim();
  if (!/BEGIN PRIVATE KEY/.test(key) || !/^[A-Z0-9]{10}$/.test(keyId) || !/^[A-Z0-9]{10}$/.test(teamId)) return null;
  return { key, keyId, teamId, topic: String(env.APNS_TOPIC || 'com.kozyramedia.goldenchess'), host: String(env.APNS_HOST || 'https://api.push.apple.com').replace(/\/+$/, '') };
}
// the provider token: good for an hour (Apple asks for a new one no more often than every 20 minutes)
export async function appleJwt(k, nowSec) {
  const key = await crypto.subtle.importKey('pkcs8', pemDer(k.key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ alg: 'ES256', kid: k.keyId })));
  const body = b64u(enc.encode(JSON.stringify({ iss: k.teamId, iat: nowSec })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return head + '.' + body + '.' + b64u(sig);
}
export function applePayload(m) {
  return { aps: { alert: { title: m.title, body: m.body }, sound: 'default' }, go: m.go || '', kind: m.kind || '' };
}
// 'sent', 'gone' (Apple says this address is no more: never again) or 'fail:<why>'
export async function sendApple(fetchFn, k, jwt, token, m) {
  const r = await fetchFn(k.host + '/3/device/' + encodeURIComponent(token), {
    method: 'POST',
    headers: { authorization: 'bearer ' + jwt, 'apns-topic': k.topic, 'apns-push-type': 'alert', 'apns-priority': '10', 'content-type': 'application/json' },
    body: JSON.stringify(applePayload(m)),
  });
  if (r.status === 200) return 'sent';
  let reason = '';
  try { reason = String(((await r.json()) || {}).reason || ''); } catch (_e) { reason = ''; }
  if (r.status === 410 || ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'].includes(reason)) return 'gone';
  return 'fail:' + r.status + (reason ? ':' + reason : '');
}

// ---- Google: the service account's key file (JSON) of the Firebase project the Android app is in
export function googleConfig(env) {
  let k = null;
  try { k = JSON.parse(String(env.FCM_SERVICE_ACCOUNT || '')); } catch (_e) { k = null; }
  if (!k || typeof k.client_email !== 'string' || typeof k.private_key !== 'string' || !/BEGIN PRIVATE KEY/.test(k.private_key) || typeof k.project_id !== 'string') return null;
  return { email: k.client_email, key: k.private_key, project: k.project_id, tokenUrl: String(env.FCM_TOKEN_URL || k.token_uri || 'https://oauth2.googleapis.com/token'),
    api: String(env.FCM_API_URL || 'https://fcm.googleapis.com').replace(/\/+$/, '') };
}
export async function googleJwt(g, nowSec) {
  const key = await crypto.subtle.importKey('pkcs8', pemDer(g.key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const body = b64u(enc.encode(JSON.stringify({ iss: g.email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: g.tokenUrl, iat: nowSec, exp: nowSec + 3600 })));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + body));
  return head + '.' + body + '.' + b64u(sig);
}
export async function googleAccess(fetchFn, g, nowSec) {
  const r = await fetchFn(g.tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + (await googleJwt(g, nowSec)) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || typeof j.access_token !== 'string') throw new Error('fcm_auth ' + r.status + ' ' + (j && j.error ? j.error : ''));
  return j.access_token;
}
export function googleMessage(token, m) {
  return { message: { token, notification: { title: m.title, body: m.body }, data: { go: m.go || '', kind: m.kind || '' },
    android: { priority: 'HIGH', notification: { icon: 'ic_stat_joker', color: '#F0B941' } } } };
}
export async function sendGoogle(fetchFn, g, access, token, m) {
  const r = await fetchFn(g.api + '/v1/projects/' + encodeURIComponent(g.project) + '/messages:send', {
    method: 'POST', headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json' }, body: JSON.stringify(googleMessage(token, m)),
  });
  if (r.status === 200) return 'sent';
  let j = null;
  try { j = await r.json(); } catch (_e) { j = null; }
  const err = (j && j.error) || {}, codes = (err.details || []).map((d) => d && d.errorCode).filter(Boolean);
  if (r.status === 404 || codes.includes('UNREGISTERED') || (r.status === 400 && /registration token/i.test(String(err.message || '')))) return 'gone';
  return 'fail:' + r.status + (codes[0] ? ':' + codes[0] : err.status ? ':' + err.status : '');
}

// ---- the message in the player's language (en when there is none for theirs)
export function messageFor(msg, lang) {
  const t = (msg[lang] && msg[lang].title) ? msg[lang] : msg.en;
  return { title: String(t.title), body: String(t.body || ''), go: msg.go || '', kind: msg.kind || 'owner' };
}
// a message as the owner gives it: { en: { title, body }, ru: { title, body }, go } (a tab of the app: play, learn…)
export function checkMessage(msg) {
  const GO = ['', 'play', 'bots', 'learn', 'ratings', 'profile'];
  if (!msg || typeof msg !== 'object' || !msg.en || typeof msg.en.title !== 'string' || !msg.en.title.trim()) return 'en_title';
  for (const l of ['en', 'ru']) {
    const x = msg[l]; if (!x) continue;
    if (typeof x.title !== 'string' || x.title.length > 80 || (x.body != null && (typeof x.body !== 'string' || x.body.length > 240))) return l + '_text';
  }
  if (msg.go != null && !GO.includes(msg.go)) return 'go';
  return null;
}
