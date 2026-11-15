// Golden Chess game server logic. Runtime-agnostic: the Supabase edge function (Deno) and the local
// test server (Node) both run this file with their own storage adapter (`repo`) and broadcaster.
// The server is the source of truth for legality (same rules module as the client), clocks (server
// time) and ratings (Glicko-2 per pool).

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-region',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

export const TCS = {
  '1+0': [60000, 0], '2+1': [120000, 1000], '3+0': [180000, 0], '3+2': [180000, 2000], '5+0': [300000, 0],
  '5+3': [300000, 3000], '10+0': [600000, 0], '10+5': [600000, 5000], '15+10': [900000, 10000],
};
export const LAG_COMP = 150;        // ms credited back per move for network lag
export const FIRST_MOVE_MS = 30000; // each side must make its first move within this time or the game is aborted
// Leaving: a player's device says it is there (`seen`, every few seconds while the game is in front of them). Away during
// the opponent's turn is fine, for as long as it takes; but the side to move whose device has been silent for GONE_MS
// (and whose turn is that old) has left the game and loses (reason 'left'). Thinking with the game in front never counts.
export const GONE_MS = 20000;
// House players (accounts run by the developer; profiles.house): seated when no one else comes, played by the opponent's
// device. Their clock doesn't run on the wall: the device says how long the move "took" (think, ms), so a player who
// walks away during the house player's turn never wins on time; the game waits for them. A house player never "leaves"
// by silence (its device is the human's): it leaves on its device's word (house_act leave).
export const HOUSE_DRIFT = 0.25;    // after a rated game a house player's rating is pulled this far back towards its target
export const HOUSE_RD_MIN = 60;     // and its rating stays this responsive

const ADJ = ['Golden', 'Swift', 'Silent', 'Brave', 'Clever', 'Royal', 'Lucky', 'Bold', 'Quiet', 'Sharp', 'Wild', 'Calm', 'Bright', 'Sly'];
const NOUN = ['Knight', 'Bishop', 'Rook', 'Queen', 'Pawn', 'Castle', 'Gambit', 'Fork', 'Pin', 'Tempo', 'Fianchetto', 'Endgame'];

class Fail extends Error {
  constructor(code, extra) { super(code); this.code = code; this.extra = extra; }
}

export function poolOf(base, inc) {
  const s = base / 1000 + (40 * inc) / 1000;
  return s < 180 ? 'bullet' : s < 480 ? 'blitz' : 'rapid';
}

// Glicko-2 for one game as one rating period (tau 0.75, RD kept in [45, 350]).
export function glicko2(r, rd, vol, or, ord, score) {
  const q = 173.7178, tau = 0.75;
  const mu = (r - 1500) / q, phi = rd / q, muj = (or - 1500) / q, phij = ord / q;
  const g = 1 / Math.sqrt(1 + (3 * phij * phij) / (Math.PI * Math.PI));
  const E = 1 / (1 + Math.exp(-g * (mu - muj)));
  const v = 1 / (g * g * E * (1 - E));
  const delta = v * g * (score - E);
  const a = Math.log(vol * vol);
  const f = (x) => { const ex = Math.exp(x); return (ex * (delta * delta - phi * phi - v - ex)) / (2 * Math.pow(phi * phi + v + ex, 2)) - (x - a) / (tau * tau); };
  let A = a, B;
  if (delta * delta > phi * phi + v) B = Math.log(delta * delta - phi * phi - v);
  else { let k = 1; while (f(a - k * tau) < 0 && k < 60) k++; B = a - k * tau; }
  let fA = f(A), fB = f(B), n = 0;
  while (Math.abs(B - A) > 1e-6 && n++ < 100) {
    const C = A + ((A - B) * fA) / (fB - fA), fC = f(C);
    if (fC * fB <= 0) { A = B; fA = fB; } else fA /= 2;
    B = C; fB = fC;
  }
  const volNew = Math.exp(A / 2);
  const phiStar = Math.sqrt(phi * phi + volNew * volNew);
  const phiNew = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  const muNew = mu + phiNew * phiNew * g * (score - E);
  return { rating: muNew * q + 1500, rd: Math.max(45, Math.min(350, phiNew * q)), vol: volNew };
}

export function createLogic(opts) {
  const { repo, GC } = opts;
  const broadcast = opts.broadcast || (async () => {});
  const now = opts.now || (() => Date.now());
  const rnd = opts.random || Math.random;
  // fire-and-forget hook (EdgeRuntime.waitUntil in production); awaited when absent
  const later = (p) => (opts.background ? (opts.background(p), undefined) : p);

  const iso = (t) => new Date(t).toISOString();
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const colorOf = (g, uid) => (g.white_id === uid ? 'w' : g.black_id === uid ? 'b' : null);
  const other = (c) => (c === 'w' ? 'b' : 'w');
  const view = (g) => Object.assign({}, g, { now: now() });

  async function game(id) {
    if (!id || typeof id !== 'string') throw new Fail('no_game');
    const g = await repo.getGame(id);
    if (!g) throw new Fail('no_game');
    return g;
  }
  async function rating(uid, pool) {
    return (await repo.getRating(uid, pool)) || { user_id: uid, pool, rating: 1500, rd: 350, vol: 0.06, games: 0, wins: 0, draws: 0, losses: 0 };
  }

  // ---- rules ----
  function replay(g) {
    const pos = new GC.Position(g.start_fen);
    const counts = {};
    counts[pos.hashKey()] = 1;
    for (const u of g.moves || []) {
      const m = pos.moveFromUci(u);
      if (!m) throw new Fail('corrupt');
      pos.makeMove(m);
      const k = pos.hashKey(); counts[k] = (counts[k] || 0) + 1;
    }
    return { pos, counts };
  }
  function endOf(pos, counts) {
    if (!pos.hasLegalMove()) return pos.inCheck() ? { result: pos.side === 0 ? '0-1' : '1-0', reason: 'checkmate' } : { result: '1/2-1/2', reason: 'stalemate' };
    if ((counts[pos.hashKey()] || 0) >= 3) return { result: '1/2-1/2', reason: 'repetition' };
    if (pos.halfmove >= 100) return { result: '1/2-1/2', reason: 'fifty' };
    if (pos.insufficientMaterial()) return { result: '1/2-1/2', reason: 'insufficient' };
    return null;
  }
  function timeoutEnd(pos, flagged) {
    const winner = other(flagged);
    if (!pos.hasMatingMaterial(winner === 'w' ? 0 : 1)) return { result: '1/2-1/2', reason: 'timeout-insufficient' };
    return { result: winner === 'w' ? '1-0' : '0-1', reason: 'timeout' };
  }
  const sideToMove = (g) => (new GC.Position(g.fen).side === 0 ? 'w' : 'b');
  const runningSince = (g) => (g.moves.length >= 2 && g.turn_started_at ? Date.parse(g.turn_started_at) : null);
  // both clocks as of time t (the running side's time deducted)
  function clocksAt(g, t) {
    const side = sideToMove(g), since = runningSince(g);
    const used = since == null || (g.house && side === g.house) ? 0 : Math.max(0, t - since);
    return {
      clock_w: side === 'w' ? Math.max(0, Math.round(g.clock_w - used)) : g.clock_w,
      clock_b: side === 'b' ? Math.max(0, Math.round(g.clock_b - used)) : g.clock_b,
    };
  }
  // side whose flag has fallen at time t (with the same lag allowance a move gets), else null
  function flagged(g, t) {
    if (g.status !== 'playing') return null;
    const since = runningSince(g);
    if (since == null) return null;
    const side = sideToMove(g);
    if (g.house && side === g.house) return null; // the house side's time is counted by its moves (see move)
    return (side === 'w' ? g.clock_w : g.clock_b) - (t - since) + LAG_COMP <= 0 ? side : null;
  }
  // the turn is old enough for the side to move to have left (worth reading `seen` for)
  function goneDue(g, t) {
    if (g.status !== 'playing') return false;
    const since = runningSince(g);
    if (since == null || t - since < GONE_MS) return false;
    return !(g.house && sideToMove(g) === g.house);
  }
  // the side to move whose device has been silent for GONE_MS (seen: [{ user_id, at }] of the game), else null
  function goneSide(g, seen, t) {
    if (!goneDue(g, t)) return null;
    const side = sideToMove(g), uid = side === 'w' ? g.white_id : g.black_id;
    const row = (seen || []).find((r) => r.user_id === uid);
    if (!row) return null; // a device that never said it was there (an older client): judged by its clock alone
    return t - Date.parse(row.at) >= GONE_MS ? side : null;
  }
  const leftPatch = (g, t, side) => overPatch(g, t, { result: side === 'w' ? '0-1' : '1-0', reason: 'left' });
  function overPatch(g, t, end, extra) {
    return Object.assign(clocksAt(g, t), { status: 'over', result: end.result, reason: end.reason, draw_offer: null }, extra || {});
  }
  function abortPatch(g, t) {
    return Object.assign(clocksAt(g, t), { status: 'aborted', result: '*', reason: 'abort', draw_offer: null });
  }

  // ---- writes: every state change is guarded by the row version, then broadcast to the game topic ----
  async function commit(g, patch) {
    const t = now();
    const row = await repo.updateGame(g.id, g.version, Object.assign({}, patch, { version: g.version + 1, updated_at: iso(t) }));
    if (!row) throw new Fail('conflict', view(await game(g.id)));
    let out = row;
    if (out.status === 'over' && out.rated && out.white_id && out.black_id && out.white_diff == null) out = await rate(out);
    const v = view(out);
    await later(broadcast('g:' + out.id, 'state', v));
    return v;
  }

  async function rate(g) {
    const [w, b] = await Promise.all([rating(g.white_id, g.pool), rating(g.black_id, g.pool)]);
    const sw = g.result === '1-0' ? 1 : g.result === '0-1' ? 0 : 0.5;
    const nw = glicko2(w.rating, w.rd, w.vol, b.rating, b.rd, sw);
    const nb = glicko2(b.rating, b.rd, b.vol, w.rating, w.rd, 1 - sw);
    if (g.house) {
      // the house player's rating moves like anyone's, then drifts back towards the strength it really plays at
      const hp = await repo.houseOf(g.house === 'w' ? g.white_id : g.black_id), n = g.house === 'w' ? nw : nb;
      if (hp) { n.rating += HOUSE_DRIFT * (hp.target - n.rating); n.rd = Math.max(HOUSE_RD_MIN, n.rd); }
    }
    const stamp = iso(now());
    const row = (p, n, s) => ({ user_id: p.user_id, pool: g.pool, rating: n.rating, rd: n.rd, vol: n.vol, games: p.games + 1,
      wins: p.wins + (s === 1 ? 1 : 0), draws: p.draws + (s === 0.5 ? 1 : 0), losses: p.losses + (s === 0 ? 1 : 0), updated_at: stamp });
    await repo.upsertRatings([row(Object.assign({}, w, { user_id: g.white_id }), nw, sw), row(Object.assign({}, b, { user_id: g.black_id }), nb, 1 - sw)]);
    const diffs = { white_diff: Math.round(nw.rating) - Math.round(w.rating), black_diff: Math.round(nb.rating) - Math.round(b.rating),
      white_after: Math.round(nw.rating), black_after: Math.round(nb.rating) };
    return (await repo.setGameFields(g.id, diffs)) || Object.assign({}, g, diffs);
  }

  // Settle a game whose clock ran out, whose first move never came or whose side to move has left; otherwise return it
  // unchanged. `seen` (the game's rows) saves a read when the caller has them.
  async function settle(g, seen) {
    if (g.status !== 'playing') return view(g);
    const t = now();
    if (g.moves.length < 2) {
      const since = Date.parse(g.moves.length === 0 ? g.created_at : g.updated_at);
      return t - since > FIRST_MOVE_MS ? commit(g, abortPatch(g, t)) : view(g);
    }
    const f = flagged(g, t);
    if (f) {
      const { pos } = replay(g);
      return commit(g, overPatch(g, t, timeoutEnd(pos, f), f === 'w' ? { clock_w: 0 } : { clock_b: 0 }));
    }
    if (goneDue(g, t)) {
      const gs = goneSide(g, seen || (await repo.seenAt(g.id)), t);
      if (gs) return commit(g, leftPatch(g, t, gs));
    }
    return view(g);
  }
  const settled = async (g, seen) => { try { return { game: await settle(g, seen) }; } catch (e) { if (e.code === 'conflict') return { game: e.extra }; throw e; } };

  // (remind: the app's reminders are on: the owner counts the players the phone reminds)
  const ACT_KINDS = new Set(['open', 'bot', 'online', 'learn', 'local', 'friend', 'remind']);
  const platformOf = (b) => (['ios', 'android', 'web'].includes(b && b.platform) ? b.platform : 'web');

  // ---- fair play (prototype, off unless opts.fair: the database needs supabase/pending/*_fair_play.sql first).
  // What the server keeps for the checks: the time each move took, measured here (games.mt, ms, -1 where unknown), and
  // how often the player's device left the game during their own turn (fair_blurs, the device's word: the window or the
  // app switched away). Players report opponents (reports); the owner looks at the reports with the scan's numbers
  // (tools/fairplay) and clears or closes the account: a closed account is out of the leaderboard, can't play other
  // people any more, and the rating its opponents lost to it in the last 30 days goes back to them.
  const FAIR = !!opts.fair;
  // lifecycle emails (opts.mail; the database part: supabase/migrations/*_email_lifecycle.sql)
  const MAIL = !!opts.mail;
  // the game layer on the account (opts.prog; the database part: supabase/migrations/*_progress.sql)
  const PROG = !!opts.prog, PROG_MAX = 64000; // a save as JSON, characters (the solved puzzles of Joker Pro's pack are in it)
  const REPORT_WHY = new Set(['engine', 'abuse', 'other']);
  const REPORTS_A_DAY = 20;
  const clampInt = (x, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(x) || 0)));
  async function notClosed(uid) {
    if (!FAIR) return;
    const p = await repo.getProfile(uid);
    if (p && p.fair === 'closed') throw new Fail('closed');
  }
  async function admin(uid) { if (!(repo.isAdmin && (await repo.isAdmin(uid)))) throw new Fail('not_admin'); }

  // ---- actions ----
  const A = {};

  A.hello = async (uid, b, caller) => {
    const guest = caller && typeof caller.guest === 'boolean' ? caller.guest : null; // null: the token doesn't say
    let prof = await repo.getProfile(uid);
    for (let i = 0; !prof && i < 8; i++) {
      const name = ADJ[Math.floor(rnd() * ADJ.length)] + NOUN[Math.floor(rnd() * NOUN.length)] + Math.floor(rnd() * (i < 4 ? 100 : 10000));
      prof = (await repo.insertProfile(uid, name, guest !== false)) || (await repo.getProfile(uid));
    }
    if (!prof) throw new Fail('profile');
    // a guest who has since saved the account with an email (or Google) login
    if (guest !== null && prof.is_guest !== guest) prof = (await repo.setGuest(uid, guest)) || Object.assign(prof, { is_guest: guest });
    const [ratings, live, admin, proMode, stores] = await Promise.all([repo.getRatings(uid), repo.liveGame(uid), repo.isAdmin ? repo.isAdmin(uid) : false, repo.proMode ? repo.proMode() : null, repo.proStores ? repo.proStores() : null,
      repo.touchSeen ? repo.touchSeen(uid) : null,
      // rem: the app says its reminders are on (each open of the app: turned off, the day's row goes without it)
      repo.noteActivity ? repo.noteActivity(uid, platformOf(b), 'open').then(() => (b && b.rem === true ? repo.noteActivity(uid, platformOf(b), 'remind') : null)).catch(() => null) : null]);
    // pro: Joker Pro, the paid tier, is shown to this player ('test': to the owner's accounts only, before it opens);
    // proc: the profiles carry who has Pro (pro_until, pro_founder), for the gold name others see
    const pro = proMode === 'on' ? 'on' : proMode === 'test' && admin ? 'test' : undefined;
    // iap: the app this player is in may sell Pro through its store (the App Store, Google Play): 'on' for everyone,
    // 'test' for the owner's accounts while a build is being tried
    const plat = platformOf(b), sm = stores && (plat === 'ios' || plat === 'android') ? stores[plat] : null;
    const iap = sm === 'on' || (sm === 'test' && admin) ? true : undefined;
    return { profile: prof, ratings: ratings || [], live: live || null, now: now(), admin: !!admin || undefined, fair: FAIR || undefined, mail: MAIL || undefined, prog: PROG || undefined,
      pro, proc: proMode != null || undefined, iap };
  };

  // the day's activity of a player (the owner's retention numbers): what they did today, on which platform. The app sends
  // each kind at most once a day; hello counts as 'open' (and 'remind' when it says the reminders are on).
  A.act = async (uid, b) => {
    const what = String(b.what || '');
    if (!ACT_KINDS.has(what)) throw new Fail('bad_kind');
    if (repo.noteActivity) await repo.noteActivity(uid, platformOf(b), what);
    return { ok: true };
  };

  // the phone's address for pushes (the app from 1.6), kept with the player who has it now (a phone signed in with
  // another account moves to it); on: false when the reminders were turned off in Settings
  A.push_token = async (uid, b) => {
    // (push: the address; the body's token is the caller's sign-in)
    const token = typeof b.push === 'string' ? b.push.trim() : '';
    const plat = b.platform === 'ios' || b.platform === 'android' ? b.platform : null;
    if (!plat || !token || token.length > 4096 || !/^[A-Za-z0-9:_.-]+$/.test(token)) throw new Fail('bad_token');
    if (!repo.savePushToken) throw new Fail('unsupported');
    await repo.savePushToken(uid, plat, token, b.on !== false);
    return { ok: true };
  };

  // the player's language and time zone (emails in their language, at a sensible hour) and their yes / no to emails
  // about their games (a saved account only: a guest has no address)
  A.prefs = async (uid, b, caller) => {
    if (!MAIL || !repo.setPrefs) throw new Fail('unsupported');
    const opt = typeof b.email_opt === 'boolean' ? b.email_opt : null;
    if (opt !== null && caller && caller.guest === true) throw new Fail('guest');
    const lang = ['en', 'ru'].includes(b.lang) ? b.lang : null;
    const tz = typeof b.tz === 'string' && b.tz.length <= 40 && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(b.tz) ? b.tz : null;
    return { prefs: await repo.setPrefs(uid, lang, tz, opt) };
  };

  // the game layer on the account: the device sends its progress, already merged with what it read here,
  // and reads it back on another device; its XP goes on the profile, the rank badge an opponent sees. Games against
  // the bots are played on the device, so what is sent is kept as it is, bounded in size and in its numbers.
  A.progress = async (uid, b) => {
    if (!PROG || !repo.progress) throw new Fail('unsupported');
    let data = null, xp = 0;
    if (b.data != null) {
      if (typeof b.data !== 'object' || Array.isArray(b.data)) throw new Fail('bad_data');
      if (JSON.stringify(b.data).length > PROG_MAX) throw new Fail('too_big');
      data = b.data;
      xp = Math.max(0, Math.min(5000000, Math.floor(+(data.prog && data.prog.xp)) || 0));
    }
    const r = (await repo.progress(uid, data, xp)) || {};
    return { data: r.data || null, xp: r.xp || 0, at: r.at || null };
  };

  // who is around: for the search dialog ("12 players online · 3 games on")
  A.lobby = async () => Object.assign({ seeking: 0, games: 0, online: 0, faces: [] }, repo.lobby ? await repo.lobby() : {});

  A.rename = async (uid, b) => {
    const name = String(b.name || '').trim().replace(/\s+/g, ' ');
    if (!/^[\p{L}\p{N}_\- ]{2,20}$/u.test(name)) throw new Fail('bad_name');
    const r = await repo.renameProfile(uid, name);
    if (r.taken) throw new Fail('name_taken');
    return { profile: r.row };
  };

  // the player's picture was put in storage by their device (or taken away): the profile says so, with a version
  A.avatar = async (uid, b) => {
    const v = b.remove ? 0 : (Math.floor(now() / 1000) % 2000000000) || 1;
    const prof = await repo.setAvatar(uid, v);
    if (!prof) throw new Fail('profile');
    return { profile: prof };
  };

  A.seek = async (uid, b) => {
    const t = TCS[b.tc];
    if (!t) throw new Fail('bad_tc');
    const pool = poolOf(t[0], t[1]), rated = b.rated !== false;
    const closed = notClosed(uid); closed.catch(() => {}); // read alongside the rating: no extra wait
    for (let i = 0; i < 3; i++) {
      const r = await rating(uid, pool);
      if (i === 0) await closed;
      const res = await repo.pair({ user: uid, tc: b.tc, pool, rating: r.rating, rated, base: t[0], inc: t[1], startFen: GC.START_FEN });
      if (!res || !res.game) return { waiting: true, now: now() };
      const g = await game(res.game);
      if (res.opponent) {
        await later(broadcast('u:' + res.opponent, 'paired', { game: g.id }));
        return { game: view(g) };
      }
      // one of our own games is still marked as playing: settle it if it's dead, else send the player back to it
      const s = await settle(g);
      if (s.status === 'playing') return { game: s };
    }
    return { waiting: true, now: now() };
  };

  // one person, two accounts: the caller signed in to both just now (their session, and the sign-in method they were
  // connecting, which turned out to have an account of its own). The HTTP layer has checked the second account's
  // token and passes its id as b.__other; the account with more games stays, the other one is merged into it.
  A.merge = async (uid, b, caller) => {
    const other = typeof b.__other === 'string' ? b.__other : null;
    if (!other) throw new Fail('unproven');
    if (caller && caller.guest === true) throw new Fail('guest');
    if (other === uid) return { keep: uid };
    if (!repo.mergeAccounts) throw new Fail('unsupported');
    const r = await repo.mergeAccounts(uid, other);
    if (!r || r.error) throw new Fail((r && r.error) || 'merge_failed');
    return { keep: r.keep, gone: r.gone };
  };

  A.cancel = async (uid) => { await repo.deleteSeek(uid); return { ok: true }; };

  // nobody came while the player was searching: seat a house player (a person searching for the same game is paired
  // instead, and while other people have the app open the house waits a little longer; see gc_house_pair)
  A.house = async (uid, b) => {
    const t = TCS[b.tc];
    if (!t) throw new Fail('bad_tc');
    const pool = poolOf(t[0], t[1]), rated = b.rated !== false;
    const [r] = await Promise.all([rating(uid, pool), notClosed(uid)]);
    const res = await repo.housePair({ user: uid, tc: b.tc, pool, rating: r.rating, rated, base: t[0], inc: t[1], startFen: GC.START_FEN });
    if (!res || !res.game) return { waiting: true, now: now() };
    const g = await game(res.game);
    if (res.house) return { game: view(g) };
    // a person was searching for the same game: they come first
    if (res.opponent) { await later(broadcast('u:' + res.opponent, 'paired', { game: g.id })); return { game: view(g) }; }
    const s = await settle(g); // one of our own games is still on
    return s.status === 'playing' ? { game: s } : { waiting: true, now: now() };
  };
  // the device of the human in a house game acts for the house player: the move itself goes through A.move (house: true)
  function houseSide(g, uid) {
    if (!g.house) throw new Fail('not_player', view(g));
    const mine = colorOf(g, uid);
    if (!mine || mine === g.house) throw new Fail('not_player', view(g));
    return g.house;
  }

  A.challenge = async (uid, b) => {
    const t = TCS[b.tc];
    if (!t) throw new Fail('bad_tc');
    const color = ['w', 'b', 'r'].includes(b.color) ? b.color : 'r';
    await Promise.all([repo.abortWaiting(uid), notClosed(uid)]);
    // a 4-digit code the friend types in (unique among waiting invites: a clash just draws again)
    let row = null;
    for (let i = 0; i < 25 && !row; i++) {
      const code = String(Math.floor(Math.random() * 10000)).padStart(4, '0'); // not opts.random: a fixed test random would clash forever
      try {
        row = await repo.insertGame({ status: 'waiting', host_id: uid, host_color: color, tc_base: t[0], tc_inc: t[1], pool: poolOf(t[0], t[1]), code,
          rated: !!b.rated, start_fen: GC.START_FEN, fen: GC.START_FEN, moves: [], sans: [], clock_w: t[0], clock_b: t[0], version: 0 });
      } catch (e) { if (!(e && e.code === '23505')) throw e; }
    }
    if (!row || !row.id) throw new Error('insert failed');
    return { game: view(row) };
  };

  A.join = async (uid, b) => {
    if (b.code != null && !b.game) {
      const w = await repo.waitingByCode(String(b.code).replace(/\D/g, ''));
      if (!w) throw new Fail('no_code');
      b = { game: w.id };
    }
    const g = await game(b.game);
    if (g.status !== 'waiting') {
      if (colorOf(g, uid) || g.host_id === uid) return { game: view(g) };
      throw new Fail('taken', view(g));
    }
    if (g.host_id === uid) return { game: view(g) };
    await notClosed(uid);
    const hostWhite = g.host_color === 'w' || (g.host_color === 'r' && rnd() < 0.5);
    const w = hostWhite ? g.host_id : uid, bl = hostWhite ? uid : g.host_id;
    const [pw, pb, rw, rb] = await Promise.all([repo.getProfile(w), repo.getProfile(bl), rating(w, g.pool), rating(bl, g.pool)]);
    const out = await commit(g, { status: 'playing', white_id: w, black_id: bl, white_name: pw ? pw.username : 'Guest', black_name: pb ? pb.username : 'Guest',
      white_rating: Math.round(rw.rating), black_rating: Math.round(rb.rating), created_at: iso(now()) });
    await later(broadcast('u:' + g.host_id, 'paired', { game: g.id }));
    return { game: out };
  };

  A.game = async (uid, b) => ({ game: view(await game(b.game)) });

  A.move = async (_, b, auth) => {
    const read = game(b.game); // the game is read while the token is checked
    read.catch(() => {});
    const uid = await auth; // an auth failure wins over any game error
    let g = await read;
    const color = b.house ? (g.house && colorOf(g, uid) && colorOf(g, uid) !== g.house ? g.house : null) : colorOf(g, uid);
    // The player may have seen the opponent's move peer-to-peer (Realtime) before the server committed it,
    // and answered at once (often a premove). Give that move a moment to land instead of refusing as stale.
    for (let i = 0; i < 40 && color && g.status === 'playing' && Number.isInteger(b.ply) && g.moves.length === b.ply - 1 && sideToMove(g) === other(color); i++) {
      await sleep(i < 12 ? 25 : 50);
      g = await game(b.game);
    }
    if (g.status !== 'playing') throw new Fail('not_playing', view(g));
    if (!color) throw new Fail('not_player', view(g));
    if (g.moves.length !== b.ply) throw new Fail('stale', view(g));
    const { pos, counts } = replay(g);
    if ((pos.side === 0 ? 'w' : 'b') !== color) throw new Fail('not_your_turn', view(g));
    const m = typeof b.uci === 'string' ? pos.moveFromUci(b.uci) : 0;
    if (!m) throw new Fail('illegal', view(g));
    const t = now();
    let cw = g.clock_w, cb = g.clock_b;
    const since = runningSince(g);
    if (b.house && since != null) {
      // the house player's time: what its device says the move took, never less than a moment
      const think = Math.max(200, Math.round(Number(b.think) || 0));
      let rem = (color === 'w' ? cw : cb) - think;
      if (rem <= 0) return { game: await commit(g, overPatch(g, t, timeoutEnd(pos, color), color === 'w' ? { clock_w: 0 } : { clock_b: 0 })) };
      rem = Math.round(rem + g.tc_inc);
      if (color === 'w') cw = rem; else cb = rem;
    } else if (since != null) {
      let rem = (color === 'w' ? cw : cb) - Math.max(0, t - since - LAG_COMP);
      if (rem <= 0) return { game: await commit(g, overPatch(g, t, timeoutEnd(pos, color), color === 'w' ? { clock_w: 0 } : { clock_b: 0 })) };
      rem = Math.round(rem + g.tc_inc);
      if (color === 'w') cw = rem; else cb = rem;
    }
    // a move after being away for the whole of a long turn comes too late: the player had left
    if (!b.house && goneDue(g, t)) { const gs = goneSide(g, await repo.seenAt(g.id), t); if (gs) return { game: await commit(g, leftPatch(g, t, gs)) }; }
    const san = pos.san(m);
    pos.makeMove(m);
    const k = pos.hashKey(); counts[k] = (counts[k] || 0) + 1;
    const moves = g.moves.concat([GC.moveToUci(m)]);
    const patch = { moves, sans: (g.sans || []).concat([san]), fen: pos.fen(), clock_w: cw, clock_b: cb,
      draw_offer: g.draw_offer === other(color) ? null : g.draw_offer, // moving declines the opponent's offer, keeps your own
      turn_started_at: moves.length >= 2 ? iso(t) : null };
    if (FAIR) {
      // the time this move took: from the start of the turn (the first two moves: from the game's start / the first move)
      const from = since != null ? since : Date.parse(g.moves.length === 0 ? g.created_at : g.updated_at);
      const took = b.house ? Math.max(200, Math.round(Number(b.think) || 0)) : Number.isFinite(from) ? Math.max(0, t - from) : -1;
      const mt = (g.mt || []).slice(0, g.moves.length);
      while (mt.length < g.moves.length) mt.push(-1);
      mt.push(Math.min(2147483647, Math.round(took)));
      patch.mt = mt;
    }
    const end = endOf(pos, counts);
    if (end) Object.assign(patch, { status: 'over', result: end.result, reason: end.reason, draw_offer: null });
    const out = await commit(g, patch);
    // the device says it left the game during this turn (n times, ms in all): kept apart from the game, for the checks
    if (FAIR && !b.house && (b.bl > 0 || b.aw > 0) && repo.noteBlur) {
      await later(repo.noteBlur({ game_id: g.id, user_id: uid, ply: g.moves.length, n: clampInt(b.bl, 0, 1000), away_ms: clampInt(b.aw, 0, 86400000) }).catch(() => null));
    }
    return { game: out };
  };

  A.claim = async (uid, b) => settled(await game(b.game));

  // the player's device says they have the game in front of them (every few seconds; not while the app is in the
  // background). A side to move that was silent for GONE_MS has left: settled here, whichever player's device asks
  // (the one still there claims the win this way; one coming back too late learns of the loss).
  A.seen = async (uid, b) => {
    const g = await game(b.game);
    if (!colorOf(g, uid)) throw new Fail('not_player', view(g));
    if (g.status !== 'playing') return { game: view(g) };
    const t = now();
    if (goneDue(g, t) || flagged(g, t)) {
      const seen = await repo.seenAt(g.id);
      if (flagged(g, t) || goneSide(g, seen, t)) return settled(g, seen);
    }
    await repo.touch(g.id, uid, iso(t));
    return { ok: true, now: t };
  };

  async function resignAs(g, color) {
    if (g.status !== 'playing') return { game: view(g) };
    const t = now();
    if (flagged(g, t)) return { game: await settle(g) };
    if (g.moves.length < 2) return { game: await commit(g, abortPatch(g, t)) };
    return { game: await commit(g, overPatch(g, t, { result: color === 'w' ? '0-1' : '1-0', reason: 'resign' })) };
  }
  A.resign = async (uid, b) => {
    const g = await game(b.game);
    if (g.status === 'waiting') {
      if (g.host_id !== uid) throw new Fail('not_player', view(g));
      return { game: await commit(g, { status: 'aborted', result: '*', reason: 'abort' }) };
    }
    if (g.status !== 'playing') return { game: view(g) };
    const color = colorOf(g, uid);
    if (!color) throw new Fail('not_player', view(g));
    return resignAs(g, color);
  };

  async function drawAs(g, color, op) {
    if (g.status !== 'playing') return { game: view(g) };
    const t = now();
    if (flagged(g, t)) return { game: await settle(g) };
    if (op === 'decline') return { game: g.draw_offer === other(color) ? await commit(g, { draw_offer: null }) : view(g) };
    if (g.draw_offer === other(color)) return { game: await commit(g, overPatch(g, t, { result: '1/2-1/2', reason: 'agreement' })) };
    if (op === 'offer' && g.moves.length >= 2 && !g.draw_offer) return { game: await commit(g, { draw_offer: color }) };
    return { game: view(g) };
  }
  A.draw = async (uid, b) => {
    const g = await game(b.game);
    if (g.status !== 'playing') return { game: view(g) };
    const color = colorOf(g, uid);
    if (!color) throw new Fail('not_player', view(g));
    return drawAs(g, color, b.op);
  };

  async function rematchAs(g, color) {
    if (g.status !== 'over' && g.status !== 'aborted') throw new Fail('not_over', view(g));
    if (g.rematch_game) return { game: view(g), next: g.rematch_game };
    if (g.rematch_offer !== other(color)) return { game: g.rematch_offer === color ? view(g) : await commit(g, { rematch_offer: color }) };
    const w = g.black_id, bl = g.white_id;
    const [pw, pb, rw, rb] = await Promise.all([repo.getProfile(w), repo.getProfile(bl), rating(w, g.pool), rating(bl, g.pool)]);
    const ng = await repo.insertGame({ status: 'playing', white_id: w, black_id: bl, white_name: pw ? pw.username : g.black_name, black_name: pb ? pb.username : g.white_name,
      white_rating: Math.round(rw.rating), black_rating: Math.round(rb.rating), tc_base: g.tc_base, tc_inc: g.tc_inc, pool: g.pool, rated: g.rated,
      start_fen: GC.START_FEN, fen: GC.START_FEN, moves: [], sans: [], clock_w: g.tc_base, clock_b: g.tc_base, version: 0, created_at: iso(now()),
      house: g.house ? other(g.house) : null, house_style: g.house ? g.house_style : null }); // colours swap, the house player comes along
    const out = await commit(g, { rematch_game: ng.id, rematch_offer: null });
    return { game: out, next: ng.id };
  }
  // the house player walks away (its device's word): the game is lost like any abandoned game, or aborted before move two
  async function leaveAs(g, color) {
    if (g.status !== 'playing') return { game: view(g) };
    const t = now();
    if (flagged(g, t)) return settled(g);
    if (g.moves.length < 2) return { game: await commit(g, abortPatch(g, t)) };
    return { game: await commit(g, leftPatch(g, t, color)) };
  }
  A.rematch = async (uid, b) => {
    const g = await game(b.game);
    if (g.status !== 'over' && g.status !== 'aborted') throw new Fail('not_over', view(g));
    const color = colorOf(g, uid);
    if (!color) throw new Fail('not_player', view(g));
    return rematchAs(g, color);
  };

  // the house player resigns, offers / accepts / declines a draw, or wants a rematch: said by the device playing it
  A.house_act = async (uid, b) => {
    const g = await game(b.game), color = houseSide(g, uid);
    if (b.op === 'resign') return resignAs(g, color);
    if (b.op === 'rematch') return rematchAs(g, color);
    if (b.op === 'draw' || b.op === 'accept') return drawAs(g, color, b.op === 'draw' ? 'offer' : 'accept');
    if (b.op === 'decline') return drawAs(g, color, 'decline');
    if (b.op === 'leave') return leaveAs(g, color);
    throw new Fail('bad_op');
  };

  // a player reports the opponent of a game they played (an engine or other help, abuse): once a game, a few a day.
  // Not for a house player's game (the developer's own account, played by the reporter's device).
  A.report = async (uid, b) => {
    if (!FAIR || !repo.addReport) throw new Fail('unsupported');
    const g = await game(b.game);
    const color = colorOf(g, uid);
    if (!color) throw new Fail('not_player');
    if (g.house) throw new Fail('house');
    const accused = color === 'w' ? g.black_id : g.white_id;
    if (!accused || g.status === 'waiting') throw new Fail('no_opponent');
    const why = REPORT_WHY.has(b.why) ? b.why : 'engine';
    const note = String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const r = await repo.addReport({ reporter: uid, accused, game_id: g.id, why, note, limit: REPORTS_A_DAY });
    if (r && r.limited) throw new Fail('too_many');
    return { ok: true, again: !!(r && r.again) || undefined };
  };

  // the owner: the players reported or flagged by the scan, the most reported first (with the scan's numbers)
  A.fair_list = async (uid) => {
    await admin(uid);
    if (!FAIR || !repo.fairList) throw new Fail('unsupported');
    return { players: await repo.fairList(50) };
  };
  // the owner's decision on one player: 'ok' (reports cleared), 'watch' (looked at again after more games), 'closed'
  A.fair_set = async (uid, b) => {
    await admin(uid);
    if (!FAIR || !repo.fairSet) throw new Fail('unsupported');
    const state = ['ok', 'watch', 'closed'].includes(b.state) ? b.state : null;
    if (!state || typeof b.user !== 'string') throw new Fail('bad_state');
    const p = await repo.getProfile(b.user);
    if (!p) throw new Fail('no_player');
    if (p.house) throw new Fail('house');
    const r = await repo.fairSet(b.user, state, uid);
    return Object.assign({ ok: true, state }, r || {});
  };

  // the leaderboard: the top 50, the pool's size, the caller's place and (when outside the top) their own row
  A.top = async (uid, b) => {
    const pool = ['bullet', 'blitz', 'rapid'].includes(b.pool) ? b.pool : 'blitz';
    const [rows, rank, total] = await Promise.all([repo.top(pool, 50), repo.rankOf ? repo.rankOf(uid, pool) : null, repo.poolSize ? repo.poolSize(pool) : null]);
    const list = rows || [];
    const me = rank && !list.some((r) => r.uid === uid) && repo.rowOf ? await repo.rowOf(uid, pool) : null;
    return { pool, rows: list, rank: rank || null, total: total == null ? list.length : total, me: me || null };
  };

  // auth: a promise of the caller, either a user id or { sub, guest } (resolved lazily so `move` can overlap
  // it with the game read)
  async function handle(authPromise, body) {
    const caller = authPromise.then((a) => (a && typeof a === 'object' ? a : { sub: a, guest: null }));
    caller.catch(() => {}); // rejections are handled where it's awaited
    try {
      const b = body && typeof body === 'object' ? body : {};
      const fn = Object.prototype.hasOwnProperty.call(A, b.action) ? A[b.action] : null;
      if (!fn) throw new Fail('bad_action');
      let out;
      if (b.action === 'move') out = await fn(null, b, caller.then((c) => c.sub));
      else { const c = await caller; out = await fn(c.sub, b, c); }
      return { status: 200, body: out };
    } catch (e) {
      if (e instanceof Fail) {
        const body = { error: e.code };
        if (e.extra && typeof e.extra === 'object') body.game = e.extra;
        // expected refusals (stale move, taken game, ...) are normal answers, not HTTP errors
        return { status: e.code === 'auth' ? 401 : 200, body };
      }
      if (e && e.code === 'auth') return { status: 401, body: { error: 'auth' } };
      console.error(e);
      return { status: 500, body: { error: 'server' } };
    }
  }

  return { handle, Fail, settle, _test: { replay, clocksAt, flagged, goneSide } };
}
