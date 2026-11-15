// The push function (supabase/functions/push/index.ts) under Deno, against Postgres (PGlite) with the migrations and a
// stand-in for both stores (Apple's APNs, Google's sign-in and FCM): the owner's key, the self-test, who a message goes
// to (the owner's own phones, everyone, one player), each in the player's language, phones the stores say are gone
// marked so, phones turned off left out, the run written down, nothing of the keys in the log.
// Run: DENO=/path/to/deno node test/server/push-local.mjs
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createDb } from './pg-harness.mjs';

const ROOT = new URL('../../', import.meta.url).pathname;
const DENO = process.env.DENO || 'deno';
let pass = 0, fail = 0;
const check = (name, cond, extra) => { if (cond) pass++; else { fail++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the database: the owner (an admin, English), Ann (Russian), Bob (English), Gus (a guest, reminders off)
const OWNER = 'aaaaaaaa-5555-4000-8000-000000000001', ANN = 'bbbbbbbb-5555-4000-8000-000000000002', BOB = 'cccccccc-5555-4000-8000-000000000003', GUS = 'dddddddd-5555-4000-8000-000000000004';
const pg = await createDb([OWNER, ANN, BOB, GUS]);
const q = async (s, a) => (await pg.query(s, a)).rows;
await q("insert into public.profiles (id, username, is_guest, lang) values ($1, 'Owner', false, 'en'), ($2, 'Ann', false, 'ru'), ($3, 'Bob', false, 'en'), ($4, 'Gus', true, 'en')", [OWNER, ANN, BOB, GUS]);
await q('insert into public.admins (user_id) values ($1)', [OWNER]);
await q(`insert into public.push_tokens (token, user_id, platform, active) values
  ('aaaa1111owner', $1, 'ios', true), ('fcm-owner:1', $1, 'android', true),
  ('bbbb2222ann', $2, 'ios', true), ('fcm-bob:1', $3, 'android', true), ('cccc3333gone', $3, 'ios', true), ('fcm-gus:1', $4, 'android', false)`, [OWNER, ANN, BOB, GUS]);
const pgServer = new PGLiteSocketServer({ db: pg, port: 0, host: '127.0.0.1', maxConnections: 8 });
await pgServer.start();
const pgPort = pgServer.server ? pgServer.server.address().port : pgServer.port;

// ---- the keys: an EC key as Apple's .p8 is, a service account's key file as Firebase gives it
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const P8 = ec.privateKey.export({ type: 'pkcs8', format: 'pem' });
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let fakeUrl = '';

// ---- the stores' stand-in: Apple takes a push with a good provider token, says 410 for a gone phone; Google signs the
// service account in, takes a push with its access token, says UNREGISTERED for a gone phone
const got = { apple: [], google: [], googleAuth: 0, bob: 0 };
const b64d = (s) => Buffer.from(s, 'base64url');
const fake = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
    const send = (st, body) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(body ? JSON.stringify(body) : ''); };
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/3/device/')) {
      const jwt = String(req.headers.authorization || '').replace(/^bearer /, ''), [h, p, s] = jwt.split('.');
      const okSig = h && crypto.verify('sha256', Buffer.from(h + '.' + p), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, b64d(s));
      const head = okSig ? JSON.parse(b64d(h)) : {}, claims = okSig ? JSON.parse(b64d(p)) : {};
      if (!okSig || head.kid !== 'KEYID12345' || claims.iss !== 'TEAMID1234') return send(403, { reason: 'InvalidProviderToken' });
      const tok = decodeURIComponent(u.pathname.slice(10));
      got.apple.push({ tok, topic: req.headers['apns-topic'], body: JSON.parse(raw) });
      return tok === 'cccc3333gone' ? send(410, { reason: 'Unregistered' }) : send(200);
    }
    if (u.pathname === '/token') {
      const a = new URLSearchParams(raw).get('assertion') || '', [h, p, s] = a.split('.');
      const okSig = h && crypto.verify('sha256', Buffer.from(h + '.' + p), rsa.publicKey, b64d(s));
      if (!okSig) return send(400, { error: 'invalid_grant' });
      got.googleAuth++;
      return send(200, { access_token: 'ya29.standin', expires_in: 3599 });
    }
    if (u.pathname === '/v1/projects/golden-chess-512108/messages:send') {
      if (req.headers.authorization !== 'Bearer ya29.standin') return send(401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
      const m = JSON.parse(raw).message; got.google.push(m);
      if (m.token === 'fcm-bob:1') got.bob++; // (Bob's phone: there the first time, gone after that)
      return m.token === 'fcm-bob:1' && got.bob > 1
        ? send(404, { error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }) : send(200, { name: 'projects/x/messages/1' });
    }
    send(404);
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
fakeUrl = 'http://127.0.0.1:' + fake.address().port;
const SA = { type: 'service_account', project_id: 'golden-chess-512108', client_email: 'push@golden-chess-512108.iam.gserviceaccount.com',
  private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: fakeUrl + '/token' };

// ---- the function under Deno
const fnPort = 21000 + Math.floor(Math.random() * 1000), FN = `http://127.0.0.1:${fnPort}/push`;
let deno = null, logs = '';
async function start(extra) {
  if (deno) { deno.kill(); await sleep(400); }
  const env = Object.assign({}, process.env, { SUPABASE_DB_URL: `postgres://postgres:x@127.0.0.1:${pgPort}/postgres`, DENO_DIR: process.env.DENO_DIR || '' }, extra || {});
  for (const k of ['APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'FCM_SERVICE_ACCOUNT']) if (!(extra && k in extra)) delete env[k];
  fs.writeFileSync('/tmp/gc-push-wrapper.ts', `Deno.serve = ((orig) => (h) => orig({ port: ${fnPort}, hostname: '127.0.0.1', onListen() {} }, h))(Deno.serve);\nawait import('${ROOT}supabase/functions/push/index.ts');\n`);
  deno = spawn(DENO, ['run', '-A', '--no-lock', '/tmp/gc-push-wrapper.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  deno.stdout.on('data', (d) => (logs += d)); deno.stderr.on('data', (d) => (logs += d));
  for (let i = 0; i < 160; i++) { try { await fetch(FN, { method: 'GET' }); return; } catch { await sleep(250); } }
  throw new Error('the function did not start\n' + logs);
}
const KEYV = 'k'.repeat(40);
const ownerKey = (mins) => q("insert into public.billing_config (key, value) values ('admin_key', jsonb_build_object('key', $1::text, 'until', (now() + ($2 || ' minutes')::interval)::text)) on conflict (key) do update set value = excluded.value", [KEYV, String(mins)]);
const call = async (body) => { const r = await fetch(FN, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const MSG = { en: { title: 'Daily puzzles are here', body: 'One a day, mate in two' }, ru: { title: 'Задачи дня уже здесь', body: 'Одна в день, мат в два хода' }, go: 'learn' };
const tok = async (t) => (await q('select active, gone_at, sent_at from public.push_tokens where token = $1', [t]))[0];

try {
  // ---- no store keys yet
  await start({});
  await ownerKey(60);
  let r = await call({ action: 'selftest', key: 'x'.repeat(40) });
  check('a wrong key: refused', r.status === 401 && r.body.error === 'auth', r);
  await ownerKey(-5);
  r = await call({ action: 'selftest', key: KEYV });
  check('the owner\'s key out of date: refused', r.status === 401, r);
  await ownerKey(60);
  r = await call({ action: 'selftest', key: KEYV });
  check('self-test without keys: neither store, the phones counted', r.status === 200 && r.body.apple === false && r.body.google === false && r.body.phones.length === 2, r.body);
  r = await call({ action: 'send', key: KEYV, to: 'admins', message: MSG });
  check('without keys nothing goes out, and it says so', r.body.sent === 0 && r.body.failed === 2 && got.apple.length === 0 && got.google.length === 0, r.body);

  // ---- both stores
  await start({ APNS_KEY: P8, APNS_KEY_ID: 'KEYID12345', APNS_TEAM_ID: 'TEAMID1234', APNS_HOST: fakeUrl, FCM_SERVICE_ACCOUNT: JSON.stringify(SA), FCM_API_URL: fakeUrl });
  r = await call({ action: 'selftest', key: KEYV });
  check('self-test: Apple\'s key signs, Google signs in, the project', r.body.apple && r.body.appleKey === 'ok' && r.body.google && r.body.googleAuth === 'ok' && r.body.googleProject === 'golden-chess-512108', r.body);
  r = await call({ action: 'send', key: KEYV, to: 'all', message: MSG, dry: true });
  check('a dry run counts the phones (a phone turned off is left out)', r.body.dry && r.body.phones.ios === 3 && r.body.phones.android === 2 && got.apple.length === 0, r.body);
  r = await call({ action: 'send', key: KEYV, to: 'admins', message: MSG });
  check('to the owner\'s own phones only: both of them', r.body.sent === 2 && got.apple.length === 1 && got.apple[0].tok === 'aaaa1111owner' && got.google.length === 1 && got.google[0].token === 'fcm-owner:1', r.body);
  check('Apple: the app\'s topic, the alert, where a tap goes', got.apple[0].topic === 'com.kozyramedia.goldenchess' && got.apple[0].body.aps.alert.title === 'Daily puzzles are here' && got.apple[0].body.go === 'learn', got.apple[0]);
  check('Google: the notification, where a tap goes, the app\'s icon', got.google[0].notification.title === 'Daily puzzles are here' && got.google[0].data.go === 'learn' && got.google[0].android.notification.icon === 'ic_stat_joker', got.google[0]);
  got.apple = []; got.google = [];
  r = await call({ action: 'send', key: KEYV, to: 'all', message: MSG });
  check('to everyone: five phones, one of them gone', r.body.sent === 4 && r.body.gone === 1 && r.body.failed === 0, r.body);
  const ann = got.apple.find((x) => x.tok === 'bbbb2222ann'), bob = got.google.find((x) => x.token === 'fcm-bob:1');
  check('each in their language: Ann in Russian, Bob in English', ann && ann.body.aps.alert.title === 'Задачи дня уже здесь' && bob && bob.notification.title === 'Daily puzzles are here', [ann && ann.body.aps.alert, bob && bob.notification]);
  check('the phone turned off gets nothing', !got.google.some((x) => x.token === 'fcm-gus:1'));
  const gone = await tok('cccc3333gone');
  check('the phone Apple says is gone is marked so, off', gone.active === false && !!gone.gone_at, gone);
  check('the phones that got it: when', !!(await tok('bbbb2222ann')).sent_at);
  got.apple = []; got.google = [];
  r = await call({ action: 'send', key: KEYV, to: BOB, message: MSG });
  check('to one player: Bob\'s phone that is still there (Google now says it is gone)', r.body.phones.android === 1 && r.body.phones.ios === 0 && r.body.gone === 1 && got.google.length === 1 && got.apple.length === 0, r.body);
  check('and it is marked gone', (await tok('fcm-bob:1')).active === false);
  const runs = await q('select target, sent, gone, failed, message from public.push_runs order by id');
  check('every send written down: to whom, the numbers, the message', runs.length === 4 && runs[2].target === 'all' && runs[2].sent === 4 && runs[2].gone === 1 && runs[3].target === BOB && runs[2].message.ru.title === 'Задачи дня уже здесь', runs.map((x) => [x.target, x.sent, x.gone, x.failed]));

  // ---- what is refused
  r = await call({ action: 'send', key: KEYV, to: 'all', message: { ru: MSG.ru } });
  check('a message without English: refused', r.body.error === 'bad_message' && r.body.why === 'en_title', r.body);
  r = await call({ action: 'send', key: KEYV, to: 'everyone-please', message: MSG });
  check('an unknown audience: refused', r.body.error === 'bad_to', r.body);
  r = await call({ action: 'send', key: KEYV, to: 'all', message: Object.assign({}, MSG, { go: 'https://elsewhere.test' }) });
  check('a tap that would leave the app: refused', r.body.error === 'bad_message' && r.body.why === 'go', r.body);
  r = await call({ action: 'nope', key: KEYV });
  check('an unknown action: refused', r.body.error === 'bad_action', r.body);

  check('the log holds none of the keys', !logs.includes('BEGIN PRIVATE KEY') && !logs.includes('ya29.standin') && !logs.includes(KEYV), logs.slice(-400));
} catch (e) {
  fail++; console.log('FAIL crashed:', e && e.stack || e, '\n--- function log ---\n' + logs.slice(-3000));
} finally {
  if (deno) deno.kill();
  fake.close(); await pgServer.stop().catch(() => {}); await pg.close().catch(() => {});
}
console.log(`push function under Deno: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
