const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let me = null, cur = 'board', subj = 'all', upSubj = null, feedF = 'all', who = 'me', rng = 90, NEED = 1, SUBJ = [], SM = {};
const fmt = n => +(+n || 0).toFixed(2), sum = o => Object.values(o || {}).reduce((a, b) => a + b, 0);
async function api(url, opt) {
  const r = await fetch(url, opt), j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Something went wrong'); return j;
}
const post = (u, b, m = 'POST') => api(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
const PAL = ['#6366f1', '#f43f5e', '#fbbf24', '#22c55e', '#06b6d4', '#a855f7'];
const colr = n => PAL[[...n].reduce((a, c) => a + c.charCodeAt(0), 0) % PAL.length];
// Avatars come from the DiceBear library (https://www.dicebear.com): "style|seed" -> SVG. Initials stay underneath as an offline fallback.
const AV_STYLES = ['adventurer', 'avataaars', 'big-ears', 'big-smile', 'lorelei', 'micah', 'miniavs', 'notionists', 'open-peeps', 'personas', 'fun-emoji', 'bottts', 'pixel-art', 'thumbs'];
const avUrl = (av, n) => { const [st, ...sd] = (av || 'adventurer|' + n).split('|'); return `https://api.dicebear.com/9.x/${AV_STYLES.includes(st) ? st : 'adventurer'}/svg?seed=${encodeURIComponent(sd.join('|') || n)}&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf`; };
const ava = (n, s = 40, av) => `<span class="ava" style="--c:${colr(n)};width:${s}px;height:${s}px;font-size:${Math.round(s * .38)}px">${esc(n.slice(0, 2).toUpperCase())}<img src="${avUrl(av, n)}" alt="" loading="lazy" onerror="this.remove()"></span>`;
const ago = t => { const m = Math.floor((Date.now() - t) / 6e4); return m < 1 ? 'just now' : m < 60 ? m + 'm ago' : m < 1440 ? Math.floor(m / 60) + 'h ago' : Math.floor(m / 1440) + 'd ago'; };
const left = t => { const ms = t - Date.now(); if (ms <= 0) return 'a few minutes'; const h = Math.floor(ms / 36e5); return h >= 24 ? Math.floor(h / 24) + 'd ' + h % 24 + 'h' : h + 'h ' + Math.floor(ms % 36e5 / 6e4) + 'm'; };
const TITLES = { board: 'Leaderboard', avatar: 'Your avatar', post: 'Post a question', feed: 'Question feed', mine: 'My questions', reports: 'Reports', docs: 'Documents' };
const RANKS = ['Newbie', 'Grinder', 'Achiever', 'Topper', 'Legend'];

// 3D tilt on cards
document.addEventListener('mousemove', e => {
  const t = e.target.closest?.('.tilt');
  $$('.tilt.hot').forEach(x => { if (x !== t) { x.classList.remove('hot'); x.style.transform = ''; } });
  if (!t) return;
  const r = t.getBoundingClientRect(), x = (e.clientX - r.left) / r.width - .5, y = (e.clientY - r.top) / r.height - .5;
  t.classList.add('hot'); t.style.transform = `perspective(900px) rotateX(${(-y * 6).toFixed(2)}deg) rotateY(${(x * 8).toFixed(2)}deg)`;
});

function chip() {
  const xp = sum(me.points), lv = Math.floor(xp / 50) + 1;
  $('#chip').innerHTML = `${ava(me.username, 32, me.avatar)}<span class="lv">Lv ${lv}</span><div class="meta"><b>${esc(me.username)}</b><small>Lv ${lv} · ${RANKS[Math.min(4, Math.floor(lv / 3))]} · ${xp} XP</small><div class="xp"><i style="width:${xp % 50 * 2}%"></i></div></div>`;
}
async function show(v) {
  try { me = await api('/api/me'); } catch { return location.reload(); }
  cur = v; $('#menu').hidden = true; window.scrollTo(0, 0); $('.main').scrollTo?.(0, 0);
  $$('.view').forEach(s => s.hidden = s.id !== 'v-' + v);
  $$('.ni[data-v]').forEach(a => a.classList.toggle('on', a.dataset.v === v));
  $('#ttl').textContent = TITLES[v]; chip();
  ({ board: loadBoard, feed: () => loadQs('feed'), mine: () => loadQs('mine'), reports: loadReports, docs: loadDocs, post: qtyUpd, avatar: loadAvatar })[v]?.();
}
// pill row built from the subjects the admin configured (+ "All", the main board)
function pills(id, items, cur, fn) {
  const el = $(id); el.innerHTML = items.map(([k, n]) => `<button data-k="${esc(k)}" class="${k === 'all' ? 'all ' : ''}${k === cur ? 'on' : ''}">${k === 'all' ? ic('star') : ''}${esc(n)}</button>`).join('');
  el.onclick = e => { const b = e.target.closest('button'); if (!b) return; $$(id + ' button').forEach(x => x.classList.toggle('on', x === b)); fn(b.dataset.k); };
}
const subjHint = () => { const s = SM[upSubj]; $('#sjhint').textContent = s && s.per > 1 ? `${s.name}: every ${s.per} questions count as 1.` : ''; };
async function loadSubjects() {
  SUBJ = await api('/api/subjects'); SM = Object.fromEntries(SUBJ.map(s => [s.key, s]));
  const on = SUBJ.filter(s => s.active), list = on.map(s => [s.key, s.name]);
  if (!SM[subj] || (subj !== 'all' && !SM[subj].active)) subj = 'all';
  if (!SM[feedF] || (feedF !== 'all' && !SM[feedF].active)) feedF = 'all';
  if (!SM[upSubj]?.active) upSubj = on[0]?.key || null;
  pills('#bsub', [['all', 'All'], ...list], subj, k => { subj = k; loadBoard(); });
  pills('#fsub', [['all', 'All'], ...list], feedF, k => { feedF = k; loadQs('feed'); });
  pills('#psub', list, upSubj, k => { upSubj = k; subjHint(); qtyUpd(); }); subjHint();
}
async function enter(u) {
  if (u.admin) return location.replace(u.home); // the admin is not a player: straight to the control center
  me = u; $('#v-auth').hidden = true; $('#app').hidden = false;
  try { await loadSubjects(); } catch { }
  const b = $('#banner'); b.hidden = !u.announcement; b.textContent = u.announcement || ''; decorate(u); loadUpd(); show('board');
}
$$('.ni[data-v], .mi[data-v]').forEach(a => a.onclick = () => show(a.dataset.v));
const out = async () => { await post('/api/logout'); location.reload(); };
$('#logout').onclick = $('#logout2').onclick = out;
$('#chip').onclick = e => { if (matchMedia('(min-width:48em)').matches) return show('avatar'); e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
document.addEventListener('click', e => { if (!e.target.closest('#menu')) $('#menu').hidden = true; const im = e.target.closest('.qi, .sol img, .md img'); if (im) { $('#lbi').src = im.src; $('#lb').hidden = false; } });
$('#lb').onclick = () => $('#lb').hidden = true;

// Auth
async function login(kind) {
  try { enter(await post('/api/' + kind, { username: $('#u').value, password: $('#p').value })); } catch (e) { $('#aerr').textContent = e.message; }
}
$('#bLogin').onclick = () => login('login'); $('#bReg').onclick = () => login('register');
$('#p').addEventListener('keydown', e => { if (e.key === 'Enter') login('login'); });

// Leaderboard (3D podium + ranked list)
async function loadBoard() {
  const L = await api('/api/leaderboard/' + subj);
  const slot = (i, cls, h) => { const u = L[i]; return `<div class="pod ${cls}" style="--h:${h}em"><div class="cube">
    ${u ? `<div class="hero"><i class="crown">${ic('crown')}</i>${ava(u.username, 70, u.avatar)}</div>` : ''}
    <div class="f fr"><b>${i + 1}</b><span>${u ? esc(u.username) : '—'}</span><em>${u ? fmt(u.points) + ' XP' : ''}</em></div><div class="f tp"></div><div class="f sd"></div></div></div>`; };
  $('#podium').innerHTML = slot(1, 's2', 10) + slot(0, 's1', 12.5) + slot(2, 's3', 7.5);
  const max = Math.max(1, L[0]?.points || 1);
  $('#rank').innerHTML = L.map((u, i) => `<div class="rk tilt ${u.username === me.username ? 'you' : ''}"><span class="n ${i < 3 ? 'm' + i : ''}">${i < 3 ? ic('medal') : i + 1}</span>${ava(u.username, 38, u.avatar)}
    <div class="grow"><div class="nm"><b>${esc(u.username)}</b>${u.username === me.username ? ' <small><b>YOU</b></small>' : ''}</div><div class="bar"><i style="width:${u.points / max * 100}%"></i></div></div>
    <div class="pts"><b>${fmt(u.points)} XP</b><small>${fmt(u.solved)} questions</small></div></div>`).join('') || '<p class="hint">No players yet.</p>';
}

// Post a question
[['fq', 'pq'], ['fs', 'ps']].forEach(([f, p]) => $('#' + f).onchange = e => { const x = e.target.files[0]; if (x) $('#' + p).src = URL.createObjectURL(x); });
$('#bPost').onclick = async () => {
  if (!upSubj) { $('#perr').textContent = 'No subject is available yet'; return; }
  const fd = new FormData(); fd.append('subject', upSubj); fd.append('note', $('#note').value); fd.append('qty', $('#qty').value);
  const q = $('#fq').files[0], s = $('#fs').files[0]; if (q) fd.append('q', q); if (s) fd.append('s', s);
  try {
    await api('/api/questions', { method: 'POST', body: fd });
    ['pq', 'ps'].forEach(i => $('#' + i).removeAttribute('src')); $('#fq').value = $('#fs').value = $('#note').value = ''; $('#qty').value = 1; $('#perr').textContent = ''; show('mine');
  } catch (e) { $('#perr').textContent = e.message; }
};

// Questions (feed + mine) with the challenge system
// upload box with a live preview of the chosen image (used for every solution upload)
const prevImg = inp => { const f = inp.files[0], im = inp.parentElement.querySelector('img'); if (f && im) im.src = URL.createObjectURL(f); };
const upForm = id => `<div class="up"><label class="drop">${ic('check', 'big-ic')} Tap to choose the solution image<input type="file" id="sol-${id}" accept="image/*" onchange="prevImg(this)"><img alt=""></label><button onclick="sendSol(${id})">Submit solution</button></div>`;
const OPEN = new Set(); // keeps "Edit / delete" open after an action
const editOpen = (id, o) => { o ? OPEN.add(id) : OPEN.delete(id); };
const OPENC = new Set(); // keeps "Comments" open after the list reloads
function qCard(q) {
  const S = { live: ['LIVE', 'live'], challenged: ['CHALLENGED', 'cha'], verified: ['VERIFIED', 'ver'], forfeited: ['FORFEITED', 'forf'] }[q.status];
  let act = '';
  if (q.status === 'live') {
    act = `<div class="chal"><div class="bar"><i style="width:${Math.min(100, q.ch / NEED * 100)}%"></i></div><small>${q.ch}/${NEED} challenges needed</small>` +
      (q.mine ? '' : `<button class="${q.iCh ? 'ghost' : 'danger'}" onclick="challenge(${q.id})">${q.iCh ? 'Withdraw challenge' : ic('swords') + ' Challenge'}</button>`) + '</div>';
    if (q.mine && !q.hasS) act += `<details><summary>Add solution (optional)</summary>${upForm(q.id)}</details>`;
  } else if (q.status === 'challenged') {
    act = q.mine ? `<div class="warn">${ic('alert')} Most players challenged this. Post your solution within <b>${left(q.dueAt)}</b> or the ${q.points} XP is removed.${upForm(q.id)}</div>`
      : `<div class="warn">${ic('swords')} Challenged: ${esc(q.username)} has <b>${left(q.dueAt)}</b> to submit the solution.</div>`;
  } else if (q.status === 'forfeited') act = '<div class="warn">Solution was not submitted in time. XP removed.</div>';
  if (q.hasS) act += `<details class="sol"><summary>View solution</summary><img src="/api/img/${q.id}/s" loading="lazy">${q.mine && q.status !== 'forfeited' ? `<button class="danger" onclick="delImg(${q.id},'s')">${ic('x')} Delete solution</button>` : ''}</details>`;
  act += cmBox(q);
  if (q.mine && q.status !== 'forfeited') act += editBox(q);
  const qimg = q.hasQ ? `<img class="qi" src="/api/img/${q.id}/q" loading="lazy">` : '';
  return `<div class="card qc"><div class="qh">${ava(q.username, 36, q.avatar)}<div><b>${esc(q.username)}</b><small>${ago(q.createdAt)} · +${q.points} XP</small></div>
    ${q.qty > 1 ? `<span class="sj">×${q.qty} questions${fmt(q.credit) !== q.qty ? ` = ${fmt(q.credit)}` : ''}</span>` : ''}<span class="sj" style="--c:${SM[q.subject]?.color || '#8b8fa8'}">${esc(SM[q.subject]?.name || q.subject)}</span><span class="st ${S[1]}">${S[0]}</span></div>${q.note ? `<p>${esc(q.note)}</p>` : ''}
    ${qimg}${act}</div>`;
}
async function loadQs(scope) {
  const r = await api(`/api/questions?scope=${scope}&subject=${scope === 'feed' && feedF !== 'all' ? feedF : ''}`); NEED = r.need;
  $(scope === 'feed' ? '#feedList' : '#mineList').innerHTML = r.items.map(qCard).join('') || '<p class="hint">No questions yet. Be the first to post one!</p>';
  OPENC.forEach(id => { if ($('#cm-' + id)) loadCm(id); }); // re-fill comment lists that were open
}
const reload = () => loadQs(cur === 'mine' ? 'mine' : 'feed');
async function challenge(id) { try { await post(`/api/questions/${id}/challenge`); } catch (e) { alert(e.message); } reload(); }
async function sendSol(id) {
  const f = $('#sol-' + id).files[0]; if (!f) return alert('Choose the solution image first');
  const fd = new FormData(); fd.append('s', f);
  try { await api(`/api/questions/${id}/solution`, { method: 'POST', body: fd }); } catch (e) { alert(e.message); } reload();
}

// Comments: every account can add up to 2 comments per question
const cmBox = q => `<details class="cm" ${OPENC.has(q.id) ? 'open' : ''} ontoggle="cmToggle(${q.id},this.open)"><summary>Comments (<span id="cmn-${q.id}">${q.cc || 0}</span>)</summary><div id="cm-${q.id}" class="cml"><small class="hint">Loading…</small></div></details>`;
function cmToggle(id, o) { if (o) { OPENC.add(id); loadCm(id); } else OPENC.delete(id); }
async function loadCm(id) {
  const el = $('#cm-' + id); if (!el) return;
  try {
    const L = await api(`/api/questions/${id}/comments`), mineN = L.filter(c => c.mine).length, n = $('#cmn-' + id); if (n) n.textContent = L.length;
    el.innerHTML = (L.map(c => `<div class="cmi"><b>${esc(c.username)}</b> <small>${ago(c.createdAt)}</small>${c.mine ? `<button class="ghost cmx" onclick="delCm(${c.id},${id})">Delete</button>` : ''}<p>${esc(c.body)}</p></div>`).join('') || '<small class="hint">No comments yet.</small>')
      + (mineN < 2 ? `<div class="cmf"><input id="cmt-${id}" maxlength="300" placeholder="Write a comment (${2 - mineN} left)" onkeydown="if(event.key==='Enter')addCm(${id})"><button onclick="addCm(${id})">Post</button></div>` : '<small class="hint">You have used your 2 comments on this question.</small>');
  } catch (e) { el.innerHTML = `<small class="hint">${esc(e.message)}</small>`; }
}
async function addCm(id) {
  const i = $('#cmt-' + id), body = i?.value.trim(); if (!body) return;
  try { await post(`/api/questions/${id}/comments`, { body }); } catch (e) { alert(e.message); }
  loadCm(id);
}
async function delCm(cid, id) {
  if (!confirm('Delete your comment?')) return;
  try { await post(`/api/comments/${cid}`, {}, 'DELETE'); } catch (e) { alert(e.message); }
  loadCm(id);
}

// Owner edits: change subject, upload / replace / delete the question or solution image, delete the post
const editBox = q => `<details class="edit" ${OPEN.has(q.id) ? 'open' : ''} ontoggle="editOpen(${q.id},this.open)"><summary>Edit / delete</summary><div class="up">
  <h4>Subject</h4>
  <div class="row"><select id="sj-${q.id}">${SUBJ.filter(s => s.active || s.key === q.subject).map(s => `<option value="${esc(s.key)}"${s.key === q.subject ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}</select><button class="ghost" onclick="saveSubj(${q.id})">Save subject</button></div>
  <h4>Question image</h4>
  <label class="drop">${ic('camera', 'big-ic')} ${q.hasQ ? 'Tap to choose a new question image' : 'Tap to add a question image'}<input type="file" id="rq-${q.id}" accept="image/*" onchange="prevImg(this)"><img alt=""></label>
  <div class="btns"><button onclick="repImg(${q.id},'q')">${q.hasQ ? 'Replace' : 'Upload'} question image</button>${q.hasQ ? `<button class="danger" onclick="delImg(${q.id},'q')">${ic('x')} Delete</button>` : ''}</div>
  <h4>Solution image</h4>
  <label class="drop">${ic('check', 'big-ic')} ${q.hasS ? 'Tap to choose a new solution image' : 'Tap to add the solution image'}<input type="file" id="rs-${q.id}" accept="image/*" onchange="prevImg(this)"><img alt=""></label>
  <div class="btns"><button onclick="repImg(${q.id},'s')">${q.hasS ? 'Replace' : 'Upload'} solution image</button>${q.hasS ? `<button class="danger" onclick="delImg(${q.id},'s')">${ic('x')} Delete</button>` : ''}</div>
  <h4>Delete post</h4>
  <button class="danger" onclick="delPost(${q.id})">${ic('x')} Delete whole post (removes its XP)</button></div></details>`;
async function saveSubj(id) {
  try { await post(`/api/questions/${id}`, { subject: $('#sj-' + id).value }, 'PATCH'); me = await api('/api/me'); chip(); } catch (e) { alert(e.message); } reload();
}
async function repImg(id, w) {
  const f = $(`#r${w}-${id}`).files[0]; if (!f) return alert('Choose an image first');
  const fd = new FormData(); fd.append('f', f);
  try { await api(`/api/questions/${id}/image/${w}`, { method: 'POST', body: fd }); } catch (e) { alert(e.message); } reload();
}
async function delImg(id, w) {
  if (!confirm('Delete this image? This cannot be undone.')) return;
  try { await api(`/api/questions/${id}/image/${w}`, { method: 'DELETE' }); } catch (e) { alert(e.message); } reload();
}
async function delPost(id) {
  if (!confirm('Delete this whole post? Its XP and comments will be removed. This cannot be undone.')) return;
  try { await post(`/api/questions/${id}`, {}, 'DELETE'); OPEN.delete(id); OPENC.delete(id); me = await api('/api/me'); chip(); } catch (e) { alert(e.message); }
  reload();
}

// Reports: stacked bar (per day, one colour per subject) + line (running total), gamified
$('#who').onchange = e => { who = e.target.value; loadReports(); };
$$('#rr button').forEach(b => b.onclick = () => { rng = +b.dataset.r; $$('#rr button').forEach(x => x.classList.toggle('on', x === b)); loadReports(); });
let REP = null, RSJ = [], rf = 0;
const ticks = (mx, L, W, T, ih) => (mx < 2 ? [0, 1] : [0, .5, 1]).map(f => { const y = T + ih - ih * f; return `<line x1="${L}" x2="${W}" y1="${y}" y2="${y}" class="gl"/><text x="${L - 6}" y="${y + 4}" class="ax" text-anchor="end">${fmt(+(mx * f).toFixed(1))}</text>`; }).join('');
function bars(D, W) { // bar width logic: group days so every bar stays >= ~2.4px wide on any screen
  const H = Math.round(Math.min(280, Math.max(170, W * .5))), L = 28, B = 22, T = 8, ih = H - B - T, iw = W - L - 4;
  const k = Math.max(1, Math.ceil(2.4 / (iw / D.length))), G = [];
  for (let i = 0; i < D.length; i += k) {
    const s = D.slice(i, i + k), v = {}; RSJ.forEach(j => v[j.key] = s.reduce((a, x) => a + (x.v[j.key] || 0), 0));
    G.push({ d: s[0].d, e: s[s.length - 1].d, v, t: sum(v) });
  }
  const n = G.length, bw = iw / n, mx = Math.max(1, ...G.map(x => x.t)), w = Math.max(1, bw - (bw > 6 ? 2 : bw > 3 ? 1 : .4));
  let g = ticks(mx, L, W, T, ih);
  G.forEach((x, i) => {
    const X = (L + i * bw).toFixed(1), parts = RSJ.filter(j => x.v[j.key] > 0), tip = esc(`${x.d}${x.e !== x.d ? ' to ' + x.e : ''}: ` + (parts.map(j => `${fmt(x.v[j.key])} ${j.name}`).join(', ') || 'nothing'));
    let y = T + ih, r = '';
    parts.forEach(j => { const h = x.v[j.key] / mx * ih; y -= h; r += `<rect x="${X}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="${esc(j.color)}" rx="1"/>`; });
    g += `<g data-tip="${tip}"><title>${tip}</title><rect x="${X}" y="${T}" width="${bw.toFixed(1)}" height="${ih}" fill="transparent"/>` + (r || `<rect x="${X}" y="${T + ih - 2}" width="${w.toFixed(1)}" height="2" class="e"/>`) + '</g>';
  });
  const step = Math.max(1, Math.round(n / Math.max(2, Math.floor(iw / 64)))); G.forEach((x, i) => { if (i % step === 0) g += `<text x="${L + i * bw}" y="${H - 6}" class="ax">${x.d.slice(5)}</text>`; });
  return { k, svg: `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" class="chart">${g}</svg>` };
}
function line(D, W) {
  const H = Math.round(Math.min(260, Math.max(160, W * .45))), L = 34, B = 22, T = 14, n = D.length, ih = H - B - T, iw = W - L - 10, acc = {}, S = {}, Tt = []; let a = 0;
  RSJ.forEach(j => { acc[j.key] = 0; S[j.key] = []; });
  D.forEach(x => { RSJ.forEach(j => { acc[j.key] += x.v[j.key] || 0; S[j.key].push(acc[j.key]); }); a += x.t; Tt.push(a); });
  const mx = Math.max(1, Tt[n - 1]), px = i => L + (n < 2 ? 0 : i * iw / (n - 1)), py = v => T + ih - v / mx * ih;
  const pl = A => A.map((v, i) => `${px(i).toFixed(1)},${py(v).toFixed(1)}`).join(' ');
  let g = `<defs><linearGradient id="ga" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6366f1" stop-opacity=".45"/><stop offset="1" stop-color="#6366f1" stop-opacity="0"/></linearGradient></defs>` + ticks(mx, L, W, T, ih);
  g += `<path d="M${px(0)},${T + ih} L${pl(Tt).replace(/ /g, ' L')} L${px(n - 1)},${T + ih}Z" fill="url(#ga)"/>`;
  RSJ.forEach(j => g += `<polyline points="${pl(S[j.key])}" fill="none" stroke="${esc(j.color)}" stroke-width="1.5" stroke-dasharray="4 3"/>`);
  g += `<polyline points="${pl(Tt)}" fill="none" stroke="#6366f1" stroke-width="2.6" stroke-linejoin="round"/><circle cx="${px(n - 1)}" cy="${py(Tt[n - 1])}" r="5" fill="#fff" stroke="#6366f1" stroke-width="3"/>`;
  const step = Math.max(1, Math.round(n / Math.max(2, Math.floor(iw / 64)))); D.forEach((x, i) => { if (i % step === 0) g += `<text x="${px(i)}" y="${H - 6}" class="ax">${x.d.slice(5)}</text>`; });
  return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" class="chart">${g}</svg>`;
}
function draw() { // re-measure and redraw whenever the container size changes (rotate, resize, sidebar toggle)
  if (!REP) return;
  $$('#rep .cw').forEach(el => {
    const W = Math.floor(el.clientWidth); if (W < 60) return;
    if (el.dataset.c === 'bars') { const r = bars(REP, W); el.innerHTML = r.svg; $('#grp').textContent = r.k > 1 ? `Each bar groups ${r.k} days so it stays readable. Tap a bar for details.` : 'Tap a bar for details.'; }
    else el.innerHTML = line(REP, W);
  });
}
new ResizeObserver(() => { cancelAnimationFrame(rf); rf = requestAnimationFrame(draw); }).observe($('#rep'));
$('#rep').addEventListener('click', e => { const g = e.target.closest('g[data-tip]'); if (g) $('#tip').textContent = g.dataset.tip; });
async function loadReports() {
  const r = await api('/api/report?who=' + encodeURIComponent(who));
  const sel = $('#who'); if (sel.options.length < 2) sel.innerHTML = '<option value="me">Me</option><option value="all">All players</option>' + r.players.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  sel.value = who;
  const used = new Set(r.days.map(x => x.s)); RSJ = r.subjects.filter(s => s.active || used.has(s.key)); // hidden subjects stay in old history
  const map = {}; r.days.forEach(x => (map[x.d] ||= {})[x.s] = x.n);
  const day = t => new Date(t).toISOString().slice(0, 10), ALL = [];
  for (let t = Date.parse(day(r.start)), end = Date.parse(day(Date.now())); t <= end; t += 864e5) { const k = day(t), v = map[k] || {}; ALL.push({ d: k, v, t: sum(v) }); }
  const D = ALL.slice(-rng), S = Object.fromEntries(RSJ.map(j => [j.key, D.reduce((s, x) => s + (x.v[j.key] || 0), 0)])), T = sum(S), tot = ALL.reduce((s, x) => s + x.t, 0);
  const best = D.reduce((m, x) => x.t > m.t ? x : m, D[0]);
  let i = ALL.length - 1, streak = 0; if (!ALL[i].t) i--; while (i >= 0 && ALL[i].t > 0) { streak++; i--; }
  const today = ALL[ALL.length - 1].t, name = who === 'me' ? 'You' : who === 'all' ? 'All players' : who;
  const BD = [['rocket', 'First question', tot >= 1], ['flame', '3-day streak', streak >= 3], ['zap', '7-day streak', streak >= 7], ['award', '25 questions', tot >= 25], ['crown', '100 questions', tot >= 100]];
  const dot = c => `<i style="background:${esc(c)}"></i>`;
  $('#rep').innerHTML = `<div class="card stat tilt"><small>Questions solved · ${esc(name)} · since ${D[0].d}</small><div class="big">${fmt(T)}</div><div class="sub">${RSJ.map(j => `<span>${esc(j.name)} <b>${fmt(S[j.key])}</b></span>`).join('')}<span>Best day <b>${fmt(best.t)}</b></span></div></div>
    <div class="stats-sm"><div class="card stat tilt"><small>Streak</small><div class="mid"><span class="fire">${ic('flame')}</span> ${streak}</div><small>days in a row</small></div>
    <div class="card stat tilt"><small>Today's goal</small><div class="ring" style="--p:${Math.min(100, today / 3 * 100)}"><b>${fmt(today)}/3</b></div></div>
    <div class="card stat tilt"><small>All-time</small><div class="mid">${fmt(tot)}</div><small>questions</small></div></div>
    <div class="card"><div class="legend">${RSJ.map(j => `<span>${dot(j.color)}${esc(j.name)}</span>`).join('')}</div><small>Questions solved per day</small><div class="cw" data-c="bars"></div><small id="grp" class="hint"></small><p id="tip" class="tip"></p></div>
    <div class="card"><div class="legend"><span>${dot('#6366f1')}Total</span>${RSJ.map(j => `<span>${dot(j.color)}${esc(j.name)}</span>`).join('')}</div><small>Running total</small><div class="cw" data-c="line"></div></div>
    <div class="card"><small>Achievements</small><div class="badges">${BD.map(b => `<span class="bd ${b[2] ? '' : 'off'}">${ic(b[0])} ${b[1]}</span>`).join('')}</div></div>`;
  REP = D; draw();
}

// Avatar picker: choose a style, then one of 12 random characters (shuffle for more)
let avSt = 'adventurer', avSel = null, avSeeds = [];
const rnd = () => Math.random().toString(36).slice(2, 8);
function avGrid() {
  $('#avStyles').innerHTML = AV_STYLES.map(s => `<button data-k="${s}" class="${s === avSt ? 'on' : ''}">${s.replace('-', ' ')}</button>`).join('');
  $('#avGrid').innerHTML = avSeeds.map(sd => `<button type="button" class="avo ${avSel === avSt + '|' + sd ? 'on' : ''}" data-sd="${esc(sd)}" aria-label="Choose this avatar"><img src="${avUrl(avSt + '|' + sd)}" alt="" loading="lazy"></button>`).join('');
  $('#avBig').innerHTML = ava(me.username, 112, avSel);
}
function loadAvatar() {
  avSel = me.avatar || 'adventurer|' + me.username; avSt = avSel.split('|')[0]; avSeeds = [avSel.split('|').slice(1).join('|'), ...Array.from({ length: 11 }, rnd)]; $('#avErr').textContent = ''; avGrid();
}
$('#avStyles').onclick = e => { const b = e.target.closest('button'); if (!b) return; avSt = b.dataset.k; avSel = avSt + '|' + avSeeds[0]; avGrid(); };
$('#avGrid').onclick = e => { const b = e.target.closest('.avo'); if (!b) return; avSel = avSt + '|' + b.dataset.sd; avGrid(); };
$('#avShuffle').onclick = () => { avSeeds = Array.from({ length: 12 }, rnd); avSel = avSt + '|' + avSeeds[0]; avGrid(); };
$('#avSave').onclick = async () => {
  const [style, ...sd] = avSel.split('|');
  try { me = { ...me, ...(await post('/api/avatar', { style, seed: sd.join('|') })) }; chip(); $('#avErr').textContent = ''; $('#avOk').textContent = 'Saved'; setTimeout(() => $('#avOk').textContent = '', 2000); }
  catch (e) { $('#avErr').textContent = e.message; }
};

// Documents
const kb = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
async function loadDocs() {
  const l = await api('/api/docs');
  $('#docList').innerHTML = l.map(d => `<div class="card qc" style="display:flex;justify-content:space-between;align-items:center"><span>${ic('file')} ${esc(d.name)}</span> <small>${kb(d.size)}</small><a class="btnl" href="/api/docs/${d.id}/file">Download</a></div>`).join('') || '<p class="hint">No documents have been shared yet.</p>';
}

// ---------- seasonal themes + decorations ----------
const GREET = { christmas: 'Merry Christmas from GrindSync! Keep your streak glowing.', newyear: 'Happy New Year! A fresh year of PYQs starts now.' };
const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { } } };
const themeFor = t => { if (t !== 'auto') return t; const d = new Date(), m = d.getMonth() + 1, day = d.getDate(); return m === 12 && day <= 26 ? 'christmas' : (m === 12 || (m === 1 && day <= 5)) ? 'newyear' : 'default'; };
function decorate(u) {
  const t = themeFor(u.theme || 'auto'), opts = (u.decor ?? 'lights,particles,hat').split(','), pref = ls.get('gs_decor') !== '0', still = matchMedia('(prefers-reduced-motion:reduce)').matches;
  const D = $('#decor'), f = $('#festive'); D.innerHTML = '';
  document.body.dataset.theme = t; document.body.toggleAttribute('data-hat', t !== 'default' && pref && opts.includes('hat'));
  f.hidden = t === 'default'; f.textContent = u.greeting || GREET[t] || '';
  $('#decoMenu').hidden = $('#decoSide').hidden = t === 'default';
  $('#decoMenu').innerHTML = ic('sparkles') + ' Decorations: ' + (pref ? 'On' : 'Off'); $('#decoSide span').textContent = 'Decorations: ' + (pref ? 'On' : 'Off');
  if (t === 'default' || !pref) return;
  const W = innerWidth, n = Math.max(10, Math.min(36, Math.round(W / 45))), R = Math.random; let h = '';
  if (opts.includes('lights')) {
    const cols = t === 'christmas' ? ['#ef4444', '#fbbf24', '#22c55e', '#38bdf8'] : ['#fbbf24', '#a78bfa', '#f472b6', '#38bdf8'];
    h += '<div class="lights">' + Array.from({ length: Math.ceil(W / 30) }, (_, i) => `<i style="--c:${cols[i % 4]};--d:${(i % 7) * .23}s;margin-top:${(Math.sin(i * .9) * .25 + .35).toFixed(2)}rem"></i>`).join('') + '</div>';
  }
  if (opts.includes('particles') && !still) h += Array.from({ length: n }, (_, i) => {
    const st = `--x:${(R() * 100).toFixed(1)}%;--s:${(.6 + R() * .9).toFixed(2)}rem;--t:${(9 + R() * 10).toFixed(1)}s;--d:-${(R() * 18).toFixed(1)}s;--dx:${((R() - .5) * 8).toFixed(1)}rem`;
    return t === 'christmas' ? `<b class="fl" style="${st}">${ic('snow')}</b>` : `<b class="cf" style="${st};--c:${['#fbbf24', '#a78bfa', '#f472b6', '#38bdf8', '#34d399'][i % 5]}"></b>`;
  }).join('');
  D.innerHTML = h;
}
const toggleDecor = () => { ls.set('gs_decor', ls.get('gs_decor') === '0' ? '1' : '0'); decorate(me); };
$('#decoMenu').onclick = $('#decoSide').onclick = toggleDecor;
let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => me && !$('#app').hidden && decorate(me), 400); });

// ---------- "What's new" panel (markdown) ----------
let UPD = null;
async function loadUpd() { try { UPD = await api('/api/updates'); $('#dot').hidden = !UPD.md || String(UPD.updatedAt) === ls.get('gs_seen'); } catch { } }
function openUpd(open = true) {
  $('#upd').hidden = $('#scrim').hidden = !open; if (!open || !UPD) return;
  $('#updBody').innerHTML = UPD.md ? mdHtml(UPD.md) : `<p class="hint" style="text-align:center;padding:1.5rem 0">${ic('bell', 'big-ic')}<br>No updates yet.<br>News from the admin will show up here.</p>`;
  $('#updAt').textContent = UPD.md ? 'Updated ' + new Date(UPD.updatedAt).toLocaleDateString() : '';
  ls.set('gs_seen', String(UPD.updatedAt)); $('#dot').hidden = true;
}
$('#bell').onclick = e => { e.stopPropagation(); openUpd(); }; $('#updX').onclick = $('#scrim').onclick = () => openUpd(false);
addEventListener('keydown', e => { if (e.key === 'Escape') { openUpd(false); $('#lb').hidden = true; } });

// ---------- club several questions into one post ----------
function qtyUpd() {
  const mx = me.maxQty || 25, i = $('#qty'); let v = Math.max(1, Math.min(mx, Math.round(+i.value) || 1)); i.max = mx; i.value = v;
  const per = SM[upSubj]?.per || 1, cr = v / per;
  $('#qxp').textContent = `Registers ${v} question${v > 1 ? 's' : ''}${per > 1 ? ` (counts as ${fmt(cr)})` : ''} · +${Math.round(cr * (me.xpPer || 10))} XP (max ${mx} per post)`;
}
$('#qm').onclick = () => { $('#qty').value = +$('#qty').value - 1; qtyUpd(); }; $('#qp').onclick = () => { $('#qty').value = +$('#qty').value + 1; qtyUpd(); };
$('#qty').oninput = qtyUpd; $$('.chips [data-q]').forEach(b => b.onclick = () => { $('#qty').value = b.dataset.q; qtyUpd(); });

(async () => { try { enter(await api('/api/me')); } catch { $('#v-auth').hidden = false; } })();
