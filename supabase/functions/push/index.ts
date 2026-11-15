// Joker Chess push notifications (Supabase Edge Function; the table is the push_tokens migration).
//
// The app (1.6 and later) gives the play function its phone's address once the player said yes to reminders. This
// function is the owner's: it sends a message to the phones (all of them, the owner's own, or one player's), each in
// the player's language, through Apple (APNs) and Google (FCM), and marks the addresses the stores say are gone.
// POST { action: 'selftest' | 'send', key } — key: the owner's key (billing_config admin_key, made in the database for a
// few hours, the same as the pay function's). send: { message: { en: { title, body }, ru: { title, body }, go }, to:
// 'admins' | 'all' | <user id>, dry } (dry: only counts who would get it).
//
// Settings (secrets the owner enters in the Supabase dashboard): APNS_KEY (the .p8 file's text), APNS_KEY_ID,
// APNS_TEAM_ID; FCM_SERVICE_ACCOUNT (the Firebase project's service account key file, JSON). Either store alone works.
// Deployed without JWT checks (config.toml): the owner's key is the pass.
import postgres from 'npm:postgres@3.4.9';
import { appleConfig, appleJwt, sendApple, googleConfig, googleAccess, sendGoogle, messageFor, checkMessage } from './send.js';

const DB_URL = Deno.env.get('SUPABASE_DB_URL')!;
const sql = postgres(DB_URL, { max: 2, prepare: false, idle_timeout: 60, onnotice: () => {} });
const env = Deno.env.toObject();
const APPLE = appleConfig(env), GOOGLE = googleConfig(env);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownerKey(key: unknown): Promise<boolean> {
  if (typeof key !== 'string' || key.length < 24) return false;
  const r = await sql`select value from public.billing_config where key = 'admin_key'`;
  const k = r.length ? r[0].value : null;
  return !!(k && typeof k.key === 'string' && k.key === key && Date.parse(k.until || '') > Date.now());
}

const now = () => Math.floor(Date.now() / 1000);
async function selftest() {
  const out: Record<string, unknown> = { apple: !!APPLE, google: !!GOOGLE };
  if (APPLE) { try { await appleJwt(APPLE, now()); out.appleKey = 'ok'; } catch (e) { out.appleKey = 'error: ' + String((e as Error).message || e); } }
  if (GOOGLE) { try { await googleAccess(fetch, GOOGLE, now()); out.googleAuth = 'ok'; out.googleProject = GOOGLE.project; } catch (e) { out.googleAuth = 'error: ' + String((e as Error).message || e); } }
  out.phones = await sql`select platform, count(*)::int as n, count(*) filter (where active and gone_at is null)::int as reachable from public.push_tokens group by 1 order by 1`;
  return out;
}

// deno-lint-ignore no-explicit-any
async function send(b: any) {
  const msg = b.message, bad = checkMessage(msg);
  if (bad) return { error: 'bad_message', why: bad };
  const to = String(b.to || '');
  if (to !== 'admins' && to !== 'all' && !UUID.test(to)) return { error: 'bad_to' };
  const rows = await sql`select t.token, t.platform, t.user_id, coalesce(p.lang, 'en') as lang from public.push_tokens t join public.profiles p on p.id = t.user_id
    where t.active and t.gone_at is null
      and (${to} = 'all' or (${to} = 'admins' and t.user_id in (select user_id from public.admins)) or t.user_id::text = ${to})`;
  const count = { ios: rows.filter((r) => r.platform === 'ios').length, android: rows.filter((r) => r.platform === 'android').length };
  if (b.dry) return { dry: true, phones: count, apple: !!APPLE, google: !!GOOGLE };
  let appleTok = '', googleTok = '';
  const errors: string[] = [];
  if (APPLE && count.ios) { try { appleTok = await appleJwt(APPLE, now()); } catch (e) { errors.push('apple_key: ' + String((e as Error).message || e)); } }
  if (GOOGLE && count.android) { try { googleTok = await googleAccess(fetch, GOOGLE, now()); } catch (e) { errors.push('google_auth: ' + String((e as Error).message || e)); } }
  let sent = 0, gone = 0, failed = 0;
  const sentT: string[] = [], goneT: string[] = [];
  for (let i = 0; i < rows.length; i += 20) {
    await Promise.all(rows.slice(i, i + 20).map(async (r) => {
      const m = messageFor(msg, r.lang);
      let res = 'fail:not_set_up';
      try {
        if (r.platform === 'ios' && appleTok) res = await sendApple(fetch, APPLE, appleTok, r.token, m);
        else if (r.platform === 'android' && googleTok) res = await sendGoogle(fetch, GOOGLE, googleTok, r.token, m);
      } catch (e) { res = 'fail:' + String((e as Error).message || e).slice(0, 80); }
      if (res === 'sent') { sent++; sentT.push(r.token); } else if (res === 'gone') { gone++; goneT.push(r.token); } else { failed++; if (errors.length < 20) errors.push(r.platform + ' ' + res); }
    }));
  }
  if (sentT.length) await sql`update public.push_tokens set sent_at = now() where token = any(${sentT})`;
  if (goneT.length) await sql`update public.push_tokens set gone_at = now(), active = false where token = any(${goneT})`;
  // deno-lint-ignore no-explicit-any
  await sql`insert into public.push_runs (target, message, sent, gone, failed, errors) values (${to}, ${sql.json(msg as any)}, ${sent}, ${gone}, ${failed}, ${sql.json(errors as any)})`;
  return { phones: count, sent, gone, failed, errors };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  // deno-lint-ignore no-explicit-any
  let b: any = {};
  try { b = JSON.parse((await req.text()) || '{}'); } catch { b = {}; }
  try {
    if (!(await ownerKey(b && b.key))) return json({ error: 'auth' }, 401);
    if (b.action === 'selftest') return json(await selftest());
    if (b.action === 'send') return json(await send(b));
    return json({ error: 'bad_action' });
  } catch (e) {
    console.error(e);
    return json({ error: 'server' }, 500);
  }
});
