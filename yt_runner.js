// yt_runner.js: schedules AI Master community posts from a plan, inside youtube.com/@iamAImaster/posts
// usage in the page: window.__PLAN = [...]; __runAll(startIndex)  (does not block; progress in window.__LOG)
// a plan entry may carry its own image folder in p.base (new versions live in p8v2/)
(() => {
const BASE = 'https://raw.githubusercontent.com/ukazyra-collab/golden-chess/tmp-aim-posts-set8/p8/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dlg = () => document.querySelector('ytd-backstage-post-dialog-renderer');
const vis = e => e && e.getClientRects().length > 0;
async function waitFor(fn, ms = 8000, step = 250) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(step); } return null; }

async function openComposer() {
  const d = dlg(); d.querySelector('#commentbox-placeholder')?.click(); await sleep(500); return d;
}
async function prepImages(p) {
  const d = await openComposer();
  const btn = [...d.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Add an image');
  if (!btn) throw new Error('no image button');
  btn.click(); await sleep(1000);
  const zone = d.querySelector('ytd-backstage-multi-image-select-renderer');
  const inp = zone.querySelector('input[type=file]');
  const dt = new DataTransfer();
  for (let i = 1; i <= p.n; i++) {
    const nm = String(i).padStart(2, '0') + '.jpg';
    const r = await fetch((p.base || BASE) + p.id + '/' + nm); if (!r.ok) throw new Error('fetch ' + nm + ' ' + r.status);
    dt.items.add(new File([await r.blob()], p.id + '_' + nm, { type: 'image/jpeg' }));
  }
  inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));
  const ok = await waitFor(() => new Set([...zone.querySelectorAll('img')].map(i => i.src).filter(s => s.startsWith('data:') || s.startsWith('blob:'))).size >= p.n, 15000);
  if (!ok) throw new Error('images did not load');
  const ed = d.querySelector('#contenteditable-root'); ed.focus(); ed.innerText = p.text; ed.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await sleep(400);
}
async function prepPoll(p) {
  const d = await openComposer();
  const btn = [...d.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Add a text poll');
  if (!btn) throw new Error('no poll button');
  btn.click(); await sleep(900);
  const poll = d.querySelector('ytd-poll-attachment');
  const ins = [...poll.querySelectorAll('input')].filter(vis);
  if (ins.length !== 2) throw new Error('poll has ' + ins.length + ' inputs');
  ins.forEach((e, i) => { e.focus(); e.value = p.opts[i]; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  const ed = d.querySelector('#contenteditable-root'); ed.focus(); ed.innerText = p.q; ed.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await sleep(400);
}
async function openSchedule() {
  const d = dlg();
  const b = [...d.querySelectorAll('button')].filter(b => b.getAttribute('aria-label') === 'Action menu');
  b[b.length - 1].click(); await sleep(800);
  const it = await waitFor(() => [...document.querySelectorAll('ytd-menu-service-item-renderer, yt-list-item-view-model, [role=menuitem], tp-yt-paper-item')].find(e => vis(e) && (e.innerText || '').trim() === 'Schedule post'), 4000);
  if (!it) throw new Error('no Schedule post item');
  it.click();
  if (!await waitFor(() => vis(dlg().querySelector('#date-picker')), 5000)) throw new Error('schedule panel did not open');
  await sleep(300);
}
async function setDate(s) {
  const d = dlg();
  if (![...document.querySelectorAll('ytd-calendar-date-picker')].some(vis)) { d.querySelector('#date-picker').click(); await sleep(700); }
  const cp = [...document.querySelectorAll('ytd-calendar-date-picker')].find(vis); const inp = cp.querySelector('input');
  inp.focus(); inp.value = s; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true }));
  inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  await sleep(700);
  const got = d.querySelector('#date-label-text')?.textContent.trim();
  if (got !== s) throw new Error('date is ' + got);
}
async function setTime(t) {
  const d = dlg(); d.querySelector('#time-picker').click(); await sleep(700);
  const re = new RegExp('^' + t.replace(' ', '\\s*') + '$');
  const it = await waitFor(() => [...document.querySelectorAll('tp-yt-paper-item[role=option]')].find(e => vis(e) && re.test((e.textContent || '').trim())), 4000);
  if (!it) throw new Error('no time ' + t);
  it.scrollIntoView({ block: 'center' }); it.click(); await sleep(600);
  const got = d.querySelector('#time-label-text')?.textContent.trim().replace(/\s/g, ' ');
  if (got !== t) throw new Error('time is ' + got);
}
async function submit(p) {
  const d = dlg();
  const date = d.querySelector('#date-label-text')?.textContent.trim(), time = d.querySelector('#time-label-text')?.textContent.trim().replace(/\s/g, ' ');
  const txt = d.querySelector('#contenteditable-root').innerText.trim();
  const want = (p.kind === 'poll' ? p.q : p.text).trim();
  if (date !== p.date || time !== p.time || txt !== want) throw new Error('check failed: ' + JSON.stringify({ date, time, txt: txt.slice(0, 40) }));
  if (p.kind !== 'poll') {
    const n = new Set([...d.querySelector('ytd-backstage-multi-image-select-renderer').querySelectorAll('img')].map(i => i.src).filter(s => s.startsWith('data:') || s.startsWith('blob:'))).size;
    if (n !== p.n) throw new Error('image count ' + n + ' != ' + p.n);
  } else {
    const ops = [...d.querySelector('ytd-poll-attachment').querySelectorAll('input')].filter(vis).map(e => e.value);
    if (JSON.stringify(ops) !== JSON.stringify(p.opts)) throw new Error('poll options ' + JSON.stringify(ops));
  }
  const b = [...d.querySelectorAll('button')].find(b => (b.innerText || '').trim() === 'Schedule' && vis(b));
  if (!b) throw new Error('no Schedule button');
  b.click();
  const cleared = await waitFor(() => (d.querySelector('#contenteditable-root')?.innerText || '').trim() === '', 15000, 400);
  if (!cleared) throw new Error('composer did not clear after Schedule');
  await sleep(1500);
}
async function one(p) {
  if (p.kind === 'poll') await prepPoll(p); else await prepImages(p);
  await openSchedule(); await setDate(p.date); await setTime(p.time); await submit(p);
}
window.__LOG = window.__LOG || [];
window.__runAll = (start = 0, end = null) => {
  window.__RUNNING = true; window.__ERR = null;
  (async () => {
    const plan = window.__PLAN; const stop = end ?? plan.length;
    for (let k = start; k < stop; k++) {
      const p = plan[k];
      try { await one(p); window.__LOG.push(`${p.i} ${p.id} ok ${p.date} ${p.time}`); window.__NEXT = k + 1; }
      catch (e) { window.__ERR = `${p.i} ${p.id}: ${e.message}`; window.__NEXT = k; break; }
    }
    window.__RUNNING = false;
  })();
  return 'started at ' + start;
};
})();
