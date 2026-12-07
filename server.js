require('dotenv').config();
const express = require('express');
const { Pool, types } = require('pg');
const bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken'), cookie = require('cookie-parser'),
  multer = require('multer'), sharp = require('sharp'), PDF = require('pdfkit'),
  crypto = require('crypto'), path = require('path');

const { PORT = 3000, ADMIN_USER = 'admin', ADMIN_PASS = 'admin123', ADMIN_PATH = '/control-center', DATABASE_URL } = process.env;
if (!DATABASE_URL) { console.error('\n!!! DATABASE_URL is required (your Neon connection string).\n'); process.exit(1); }
const CC = /^\/[a-z0-9_-]{3,40}$/i.test(ADMIN_PATH) ? ADMIN_PATH : '/control-center';
const ON_RENDER = !!process.env.RENDER;
if (ON_RENDER && ADMIN_PASS === 'admin123') { console.error('\n!!! Refusing to start: set a real ADMIN_PASS in the Render dashboard.\n'); process.exit(1); }
const DAY = 864e5, PALETTE = ['#06b6d4', '#f43f5e', '#a855f7', '#f97316', '#ec4899', '#22c55e', '#eab308'];
const MAX_COMMENTS = 2; // comments per account per question

// ---- Postgres / Neon ----
types.setTypeParser(20, v => parseInt(v, 10)); // int8 -> number (timestamps, ids, COUNT, SUM(int))
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: /neon\.tech|sslmode=require/.test(DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
  max: 10,
});
pool.on('error', err => console.error('PG pool error', err));
sharp.cache(false); sharp.concurrency(1);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id BIGSERIAL PRIMARY KEY, username TEXT UNIQUE, hash TEXT,
  is_admin INTEGER DEFAULT 0, created_at BIGINT, avatar TEXT);
CREATE TABLE IF NOT EXISTS subjects(
  id BIGSERIAL, key TEXT PRIMARY KEY, name TEXT, per INTEGER DEFAULT 1,
  color TEXT, pos INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS docs(
  id BIGSERIAL PRIMARY KEY, name TEXT, filename TEXT, mime TEXT, size INTEGER,
  data BYTEA, visible INTEGER DEFAULT 1, created_at BIGINT);
CREATE TABLE IF NOT EXISTS questions(
  id BIGSERIAL PRIMARY KEY, user_id BIGINT, username TEXT, subject TEXT, note TEXT,
  q BYTEA, s BYTEA, qh TEXT UNIQUE, status TEXT DEFAULT 'live', points INTEGER DEFAULT 0,
  created_at BIGINT, expires_at BIGINT, due_at BIGINT, solved_at BIGINT,
  qty INTEGER DEFAULT 1, credit REAL);
CREATE INDEX IF NOT EXISTS i_q_user ON questions(user_id, created_at);
CREATE TABLE IF NOT EXISTS challenges(
  question_id BIGINT, user_id BIGINT, created_at BIGINT,
  PRIMARY KEY(question_id, user_id));
CREATE TABLE IF NOT EXISTS comments(
  id BIGSERIAL PRIMARY KEY, question_id BIGINT, user_id BIGINT, username TEXT, body TEXT, created_at BIGINT);
CREATE INDEX IF NOT EXISTS i_cm_q ON comments(question_id, user_id);
CREATE TABLE IF NOT EXISTS media(
  id BIGSERIAL PRIMARY KEY, name TEXT, mime TEXT, data BYTEA, created_at BIGINT);
`;

const getSet = async (k, d) => (await pool.query('SELECT value FROM settings WHERE key=$1', [k])).rows[0]?.value ?? d;
const setSet = async (k, v) => pool.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, String(v)]);
let JWT_SECRET;

// ---- Helpers ----
const app = express();
app.set('trust proxy', 1);
app.get('/healthz', async (req, res) => { try { await pool.query('SELECT 1'); res.send('ok'); } catch { res.status(500).send('db'); } });
app.disable('x-powered-by');
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' }); next(); });
app.use(express.json({ limit: '100kb' }), cookie(), express.static('public', { maxAge: '1h' }));

const hits = new Map(), tooMany = (key, max, ms) => { const now = Date.now(), h = (hits.get(key) || []).filter(t => now - t < ms); hits.set(key, h); return h.length >= max; };
const note = key => hits.set(key, [...(hits.get(key) || []), Date.now()]);
setInterval(() => hits.clear(), 3600e3).unref();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const wrap = f => (req, res, next) => Promise.resolve(f(req, res, next)).catch(next);
const auth = (req, res, next) => { try { req.u = jwt.verify(req.cookies.t, JWT_SECRET); next(); } catch { res.status(401).json({ error: 'Login required' }); } };
const adminOnly = (req, res, next) => req.u.admin ? next() : res.status(403).json({ error: 'Admin only' });
const playerOnly = (req, res, next) => req.u.admin ? res.status(403).json({ error: 'The admin is not a player' }) : next();
const setCookie = (res, u) => res.cookie('t', jwt.sign({ id: u.id, name: u.username, admin: !!u.is_admin }, JWT_SECRET, { expiresIn: '7d' }),
  { httpOnly: true, sameSite: 'lax', secure: ON_RENDER, maxAge: 7 * DAY });
const userById = async id => (await pool.query('SELECT * FROM users WHERE id=$1', [id])).rows[0];
const ptsOf = async id => Object.fromEntries((await pool.query("SELECT subject, SUM(points)::int p FROM questions WHERE user_id=$1 AND status!='forfeited' GROUP BY subject", [id])).rows.map(r => [r.subject, r.p]));
const pack = async u => {
  const [points, announcement, theme, greeting, decor, maxQty, xpPer] = await Promise.all([
    ptsOf(u.id), getSet('announcement', ''), getSet('theme', 'auto'),
    getSet('greeting', ''), getSet('decor', 'lights,particles,hat'),
    getSet('max_qty', 25), getSet('default_points', 10),
  ]);
  return { username: u.username, avatar: u.avatar || null, admin: !!u.is_admin, home: u.is_admin ? CC : undefined,
    points, announcement, theme, greeting, decor, maxQty: +maxQty, xpPer: +xpPer };
};
const compress = b => sharp(b).rotate().resize({ width: 1200, withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const needFor = async () => Math.floor(((await pool.query('SELECT COUNT(*)::int n FROM users WHERE is_admin=0')).rows[0].n - 1) / 2) + 1;
const NOT_ADMIN_Q = 'user_id NOT IN (SELECT id FROM users WHERE is_admin=1)';
const subjRow = r => ({ key: r.key, name: r.name, per: r.per, color: r.color, active: !!r.active });
const allSubjects = async () => (await pool.query('SELECT * FROM subjects ORDER BY pos, id')).rows.map(subjRow);
const subjOrNull = async k => (k && (await pool.query('SELECT 1 FROM subjects WHERE key=$1', [String(k)])).rows[0]) ? String(k) : null;

const sweep = async () => {
  const now = Date.now();
  const rows = (await pool.query("SELECT id FROM questions WHERE status='challenged' AND due_at<=$1", [now])).rows;
  for (const r of rows) await pool.query("UPDATE questions SET status='forfeited' WHERE id=$1", [r.id]);
  await pool.query('UPDATE questions SET q=NULL, s=NULL WHERE expires_at<=$1 AND (q IS NOT NULL OR s IS NOT NULL)', [now]);
};

// ---- Auth ----
app.post('/api/register', wrap(async (req, res) => {
  const { username = '', password = '' } = req.body;
  if (tooMany('r' + req.ip, 20, 3600e3)) return res.status(429).json({ error: 'Too many sign-ups from this network. Try again later.' });
  note('r' + req.ip);
  if (!/^[a-z0-9_]{3,20}$/i.test(username)) return res.status(400).json({ error: 'Username: 3-20 letters, numbers or _' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const name = username.toLowerCase();
  if ((await pool.query('SELECT 1 FROM users WHERE username=$1', [name])).rows[0]) return res.status(400).json({ error: 'Username taken' });
  const r = await pool.query('INSERT INTO users(username,hash,created_at) VALUES($1,$2,$3) RETURNING id', [name, await bcrypt.hash(password, 10), Date.now()]);
  const u = await userById(r.rows[0].id);
  setCookie(res, u); res.json(await pack(u));
}));
app.post('/api/login', wrap(async (req, res) => {
  if (tooMany('l' + req.ip, 10, 15 * 60e3)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  const u = (await pool.query('SELECT * FROM users WHERE username=$1', [String(req.body.username || '').toLowerCase()])).rows[0];
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.hash))) { note('l' + req.ip); return res.status(400).json({ error: 'Wrong username or password' }); }
  setCookie(res, u); res.json(await pack(u));
}));
app.post('/api/logout', (req, res) => { res.clearCookie('t'); res.json({ ok: true }); });
const AV_STYLES = ['adventurer', 'avataaars', 'big-ears', 'big-smile', 'lorelei', 'micah', 'miniavs', 'notionists', 'open-peeps', 'personas', 'fun-emoji', 'bottts', 'pixel-art', 'thumbs'];
app.post('/api/avatar', auth, playerOnly, wrap(async (req, res) => {
  const style = String(req.body.style || ''), seed = String(req.body.seed || '').trim();
  if (!AV_STYLES.includes(style) || !/^[\w -]{1,30}$/.test(seed)) return res.status(400).json({ error: 'Pick an avatar from the list' });
  await pool.query('UPDATE users SET avatar=$1 WHERE id=$2', [style + '|' + seed, req.u.id]);
  res.json({ ok: true, avatar: style + '|' + seed });
}));
app.get('/api/me', auth, wrap(async (req, res) => { const u = await userById(req.u.id); u ? res.json(await pack(u)) : res.status(401).json({ error: 'Login required' }); }));

// ---- Questions ----
app.get('/api/subjects', auth, wrap(async (req, res) => res.json(await allSubjects())));
app.post('/api/questions', auth, playerOnly, upload.fields([{ name: 'q', maxCount: 1 }, { name: 's', maxCount: 1 }]), wrap(async (req, res) => {
  const { subject, note = '' } = req.body, f = req.files || {}, qty = Math.round(+req.body.qty || 1), maxQ = +(await getSet('max_qty', 25));
  const sj = (await pool.query('SELECT * FROM subjects WHERE key=$1 AND active=1', [String(subject)])).rows[0];
  if (!sj) return res.status(400).json({ error: 'Pick a subject' });
  if (!f.q) return res.status(400).json({ error: 'Upload the question image' });
  if (!(qty >= 1 && qty <= maxQ)) return res.status(400).json({ error: `You can register 1 to ${maxQ} questions at a time` });
  const q = await compress(f.q[0].buffer), s = f.s ? await compress(f.s[0].buffer) : null, qh = sha(q);
  if ((await pool.query('SELECT 1 FROM questions WHERE qh=$1', [qh])).rows[0]) return res.status(400).json({ error: 'This question was already posted' });
  const now = Date.now(), credit = qty / (sj.per || 1), pts = Math.round(credit * +(await getSet('default_points', 10)));
  await pool.query('INSERT INTO questions(user_id,username,subject,note,q,s,qh,status,points,created_at,expires_at,solved_at,qty,credit) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',
    [req.u.id, req.u.name, sj.key, note.slice(0, 200), q, s, qh, s ? 'verified' : 'live', pts, now, now + (+(await getSet('retention_days', 7))) * DAY, s ? now : null, qty, credit]);
  res.json({ ok: true });
}));
app.get('/api/questions', auth, wrap(async (req, res) => {
  await sweep();
  const mine = req.query.scope === 'mine' ? 1 : 0, sub = await subjOrNull(req.query.subject);
  const rows = (await pool.query(`SELECT id, user_id, username, (SELECT avatar FROM users WHERE id=questions.user_id) AS avatar, subject, note, status, points, qty, credit,
    created_at AS "createdAt", expires_at AS "expiresAt", due_at AS "dueAt",
    (q IS NOT NULL) AS "hasQ", (s IS NOT NULL) AS "hasS",
    (SELECT COUNT(*)::int FROM challenges c WHERE c.question_id=questions.id) AS ch,
    (SELECT COUNT(*)::int FROM comments cm WHERE cm.question_id=questions.id) AS cc,
    EXISTS(SELECT 1 FROM challenges c WHERE c.question_id=questions.id AND c.user_id=$1) AS "iCh"
    FROM questions WHERE ${NOT_ADMIN_Q} AND ($2::int=0 OR user_id=$3) AND ($4::text IS NULL OR subject=$5) ORDER BY id DESC LIMIT 100`,
    [req.u.id, mine, req.u.id, sub, sub])).rows;
  res.json({ need: await needFor(), items: rows.map(r => ({ ...r, mine: r.user_id === req.u.id, iCh: !!r.iCh })) });
}));
app.post('/api/questions/:id/challenge', auth, playerOnly, wrap(async (req, res) => {
  const id = +req.params.id, q = (await pool.query('SELECT * FROM questions WHERE id=$1', [id])).rows[0];
  if (!q) return res.status(404).json({ error: 'Not found' });
  if (q.user_id === req.u.id) return res.status(400).json({ error: "You can't challenge your own question" });
  if (q.status !== 'live') return res.status(400).json({ error: 'This question can no longer be challenged' });
  const has = (await pool.query('SELECT 1 FROM challenges WHERE question_id=$1 AND user_id=$2', [id, req.u.id])).rows[0];
  if (has) await pool.query('DELETE FROM challenges WHERE question_id=$1 AND user_id=$2', [id, req.u.id]);
  else await pool.query('INSERT INTO challenges(question_id,user_id,created_at) VALUES($1,$2,$3)', [id, req.u.id, Date.now()]);
  const n = (await pool.query('SELECT COUNT(*)::int n FROM challenges WHERE question_id=$1', [id])).rows[0].n;
  if (n >= await needFor()) {
    await pool.query("UPDATE questions SET status='challenged', due_at=$1 WHERE id=$2", [Date.now() + (+(await getSet('solution_hours', 48))) * 36e5, id]);
  }
  res.json({ ok: true });
}));
app.post('/api/questions/:id/solution', auth, playerOnly, upload.single('s'), wrap(async (req, res) => {
  await sweep();
  const q = (await pool.query('SELECT * FROM questions WHERE id=$1', [+req.params.id])).rows[0];
  if (!q || q.user_id !== req.u.id) return res.status(404).json({ error: 'Not found' });
  if (!['live', 'challenged'].includes(q.status)) return res.status(400).json({ error: 'No solution needed for this question' });
  if (!req.file) return res.status(400).json({ error: 'Choose the solution image' });
  await pool.query("UPDATE questions SET s=$1, status='verified', solved_at=$2 WHERE id=$3", [await compress(req.file.buffer), Date.now(), q.id]);
  res.json({ ok: true });
}));

// ---- Comments: every account can add up to MAX_COMMENTS (2) comments per question ----
app.get('/api/questions/:id/comments', auth, wrap(async (req, res) => {
  const rows = (await pool.query('SELECT id, user_id, username, body, created_at AS "createdAt" FROM comments WHERE question_id=$1 ORDER BY id', [+req.params.id])).rows;
  res.json(rows.map(r => ({ id: r.id, username: r.username, body: r.body, createdAt: r.createdAt, mine: r.user_id === req.u.id })));
}));
app.post('/api/questions/:id/comments', auth, playerOnly, wrap(async (req, res) => {
  const id = +req.params.id, body = String(req.body.body || '').trim().slice(0, 300);
  if (!body) return res.status(400).json({ error: 'Write something first' });
  if (!(await pool.query('SELECT 1 FROM questions WHERE id=$1', [id])).rows[0]) return res.status(404).json({ error: 'Question not found' });
  // one atomic statement: inserts only if this account has fewer than MAX_COMMENTS on this question
  const r = await pool.query(`INSERT INTO comments(question_id,user_id,username,body,created_at)
    SELECT $1::bigint, $2::bigint, $3::text, $4::text, $5::bigint
    WHERE (SELECT COUNT(*) FROM comments WHERE question_id=$1::bigint AND user_id=$2::bigint) < $6::int RETURNING id`,
    [id, req.u.id, req.u.name, body, Date.now(), MAX_COMMENTS]);
  if (!r.rows[0]) return res.status(400).json({ error: `You can post at most ${MAX_COMMENTS} comments on a question` });
  res.json({ ok: true });
}));
app.delete('/api/comments/:id', auth, playerOnly, wrap(async (req, res) => { // delete your own comment (frees a slot)
  const r = await pool.query('DELETE FROM comments WHERE id=$1 AND user_id=$2', [+req.params.id, req.u.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

// ---- Owner edits (any player, own posts only): change subject, replace / delete images, delete the post ----
const mineQ = async (req, res) => {
  const q = (await pool.query('SELECT * FROM questions WHERE id=$1', [+req.params.id])).rows[0];
  if (!q || q.user_id !== req.u.id) { res.status(404).json({ error: 'Not found' }); return null; }
  if (q.status === 'forfeited') { res.status(400).json({ error: 'This post was forfeited and can no longer be edited' }); return null; }
  return q;
};
app.patch('/api/questions/:id', auth, playerOnly, wrap(async (req, res) => { // change subject (and optionally the note)
  const q = await mineQ(req, res); if (!q) return;
  const sj = (await pool.query('SELECT * FROM subjects WHERE key=$1', [String(req.body.subject || '')])).rows[0];
  if (!sj || !(sj.active || sj.key === q.subject)) return res.status(400).json({ error: 'Pick a valid subject' });
  const credit = (+q.qty || 1) / (+sj.per || 1), rate = +q.credit > 0 ? +q.points / +q.credit : +(await getSet('default_points', 10)); // keep the XP rate the post was created with
  const nt = req.body.note === undefined ? q.note : String(req.body.note).slice(0, 200);
  await pool.query('UPDATE questions SET subject=$1, credit=$2, points=$3, note=$4 WHERE id=$5', [sj.key, credit, Math.round(credit * rate), nt, q.id]);
  res.json({ ok: true });
}));
app.delete('/api/questions/:id', auth, playerOnly, wrap(async (req, res) => { // delete the whole post: its XP, stats, challenges and comments go with it
  const id = +req.params.id, q = (await pool.query('SELECT user_id FROM questions WHERE id=$1', [id])).rows[0];
  if (!q || q.user_id !== req.u.id) return res.status(404).json({ error: 'Not found' });
  await pool.query('DELETE FROM challenges WHERE question_id=$1', [id]);
  await pool.query('DELETE FROM comments WHERE question_id=$1', [id]);
  await pool.query('DELETE FROM questions WHERE id=$1', [id]);
  res.json({ ok: true });
}));
app.post('/api/questions/:id/image/:w', auth, playerOnly, upload.single('f'), wrap(async (req, res) => { // replace q or s image
  const w = req.params.w; if (!['q', 's'].includes(w)) return res.status(400).json({ error: 'Bad image type' });
  const q = await mineQ(req, res); if (!q) return;
  if (!req.file) return res.status(400).json({ error: 'Choose an image' });
  const b = await compress(req.file.buffer), exp = Date.now() + (+(await getSet('retention_days', 7))) * DAY;
  if (w === 'q') {
    const h = sha(b);
    if ((await pool.query('SELECT 1 FROM questions WHERE qh=$1 AND id<>$2', [h, q.id])).rows[0]) return res.status(400).json({ error: 'This question was already posted' });
    await pool.query('UPDATE questions SET q=$1, qh=$2, expires_at=$3 WHERE id=$4', [b, h, exp, q.id]);
  } else {
    await pool.query("UPDATE questions SET s=$1, status=CASE WHEN status IN ('live','challenged') THEN 'verified' ELSE status END, solved_at=COALESCE(solved_at,$2), expires_at=$3 WHERE id=$4", [b, Date.now(), exp, q.id]);
  }
  res.json({ ok: true });
}));
app.delete('/api/questions/:id/image/:w', auth, playerOnly, wrap(async (req, res) => { // delete q or s image (post, XP and stats stay)
  const w = req.params.w; if (!['q', 's'].includes(w)) return res.status(400).json({ error: 'Bad image type' });
  const q = await mineQ(req, res); if (!q) return;
  if (w === 'q') await pool.query('UPDATE questions SET q=NULL WHERE id=$1', [q.id]); // qh stays, so the same image can't be re-posted for XP
  else {
    const n = (await pool.query('SELECT COUNT(*)::int n FROM challenges WHERE question_id=$1', [q.id])).rows[0].n;
    if (n >= await needFor()) return res.status(400).json({ error: 'A challenged solution cannot be deleted. Replace it instead.' });
    await pool.query("UPDATE questions SET s=NULL, status=CASE WHEN status='verified' THEN 'live' ELSE status END, solved_at=NULL WHERE id=$1", [q.id]);
  }
  res.json({ ok: true });
}));
app.get('/api/img/:id/:w', auth, wrap(async (req, res) => {
  const r = (await pool.query('SELECT q,s FROM questions WHERE id=$1', [+req.params.id])).rows[0], b = r && (req.params.w === 's' ? r.s : r.q);
  if (!b) return res.status(404).end();
  res.type('jpeg').send(b);
}));

// ---- Leaderboard & reports ----
app.get('/api/leaderboard/:subject', auth, wrap(async (req, res) => {
  const k = req.params.subject;
  if (k !== 'all' && !(await subjOrNull(k))) return res.status(400).json({ error: 'Bad subject' });
  res.json((await pool.query(`SELECT u.username, u.avatar, COALESCE(SUM(q.points),0)::int AS points, COALESCE(SUM(q.credit),0) AS solved
    FROM users u LEFT JOIN questions q ON q.user_id=u.id AND q.status!='forfeited' AND ($1='all' OR q.subject=$2)
    WHERE u.is_admin=0 GROUP BY u.id ORDER BY points DESC, u.id LIMIT 50`, [k, k])).rows);
}));
app.get('/api/report', auth, wrap(async (req, res) => {
  const who = String(req.query.who || 'me'), now = Date.now(); let uid = null, join;
  if (who === 'all') join = (await pool.query('SELECT MIN(created_at) m FROM users WHERE is_admin=0')).rows[0].m;
  else {
    const u = who === 'me' ? await userById(req.u.id) : (await pool.query('SELECT * FROM users WHERE username=$1 AND is_admin=0', [who.toLowerCase()])).rows[0];
    if (!u) return res.status(404).json({ error: 'Player not found' });
    uid = u.id; join = u.created_at;
  }
  const start = Math.max(join || now, now - 730 * DAY);
  const days = (await pool.query(`SELECT to_char(to_timestamp(created_at::float8/1000), 'YYYY-MM-DD') d, subject s, SUM(credit)::float n
    FROM questions WHERE status!='forfeited' AND created_at>=$1 AND ($2::bigint IS NULL OR user_id=$2) AND ${NOT_ADMIN_Q} GROUP BY d, subject`, [start, uid])).rows;
  res.json({ start, days, subjects: await allSubjects(), players: (await pool.query('SELECT username FROM users WHERE is_admin=0 ORDER BY username')).rows.map(x => x.username) });
}));

// ---- PDF ----
app.get('/api/pdf', auth, playerOnly, wrap(async (req, res) => {
  const qs = (await pool.query('SELECT * FROM questions WHERE user_id=$1 ORDER BY id DESC', [req.u.id])).rows, SN = Object.fromEntries((await allSubjects()).map(x => [x.key, x.name]));
  const d = new PDF({ margin: 40, size: 'A4' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="grindsync-report.pdf"');
  d.pipe(res);
  d.rect(0, 0, 595, 70).fill('#090914');
  d.fillColor('#818cf8').fontSize(20).text('GRINDSYNC - PYQ PLANNER REPORT', 40, 26);
  d.fillColor('#000').fontSize(10).text(`Player: ${req.u.name}    Generated: ${new Date().toLocaleString()}`, 40, 88);
  d.y = 115;
  if (!qs.length) d.text('No questions posted yet.');
  for (const s of qs) {
    if (d.y > 520) { d.addPage(); d.y = 40; }
    d.x = 40;
    d.fontSize(12).fillColor('#000').text(`${(SN[s.subject] || s.subject).toUpperCase()} - ${s.status.toUpperCase()} - ${s.qty || 1} question(s) - ${s.points} XP`);
    d.fontSize(8).fillColor('#555').text(`Posted ${new Date(s.created_at).toLocaleString()}${s.note ? ' | ' + s.note : ''}`);
    const y = d.y + 6;
    d.fontSize(7).fillColor('#999').text('QUESTION', 40, y).text('SOLUTION', 300, y);
    if (s.q) d.image(s.q, 40, y + 10, { fit: [240, 190] }); else d.fontSize(9).text('(image removed after retention period)', 40, y + 20);
    if (s.s) d.image(s.s, 300, y + 10, { fit: [240, 190] }); else d.fontSize(9).fillColor('#999').text('(no solution submitted)', 300, y + 20);
    d.y = y + 215;
  }
  d.end();
}));

// ---- Control center ----
const docUp = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const A = [auth, adminOnly];
app.get(CC, (req, res) => res.set('X-Robots-Tag', 'noindex, nofollow').set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'views', 'control-center.html')));
const subjIn = b => ({ name: String(b.name ?? '').trim().slice(0, 30), per: Math.round(+b.per || 1), color: /^#[0-9a-f]{6}$/i.test(b.color) ? b.color.toLowerCase() : null });
app.get('/api/cc/subjects', ...A, wrap(async (req, res) => res.json((await pool.query('SELECT s.*, (SELECT COUNT(*)::int FROM questions q WHERE q.subject=s.key) AS used FROM subjects s ORDER BY pos, id')).rows.map(r => ({ ...subjRow(r), used: r.used })))));
app.post('/api/cc/subjects', ...A, wrap(async (req, res) => {
  const b = subjIn(req.body);
  if (!b.name) return res.status(400).json({ error: 'Give the subject a name' });
  if (!(b.per >= 1 && b.per <= 20)) return res.status(400).json({ error: '"Questions that count as 1" must be 1-20' });
  if ((await pool.query('SELECT 1 FROM subjects WHERE lower(name)=lower($1)', [b.name])).rows[0]) return res.status(400).json({ error: 'A subject with this name already exists' });
  let key = b.name.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20) || 'subject', k = key, i = 1;
  while (k === 'all' || (await pool.query('SELECT 1 FROM subjects WHERE key=$1', [k])).rows[0]) k = key + ++i;
  const n = (await pool.query('SELECT COUNT(*)::int n, COALESCE(MAX(pos),-1)+1 p FROM subjects')).rows[0];
  await pool.query('INSERT INTO subjects(key,name,per,color,pos) VALUES($1,$2,$3,$4,$5)', [k, b.name, b.per, b.color || PALETTE[n.n % PALETTE.length], n.p]);
  res.json({ ok: true });
}));
app.put('/api/cc/subjects/:key', ...A, wrap(async (req, res) => {
  const cur = (await pool.query('SELECT * FROM subjects WHERE key=$1', [req.params.key])).rows[0];
  if (!cur) return res.status(404).json({ error: 'Subject not found' });
  const b = subjIn({ name: cur.name, per: cur.per, color: cur.color, ...req.body }), active = req.body.active === undefined ? cur.active : (req.body.active ? 1 : 0);
  if (!b.name) return res.status(400).json({ error: 'Give the subject a name' });
  if (!(b.per >= 1 && b.per <= 20)) return res.status(400).json({ error: '"Questions that count as 1" must be 1-20' });
  if ((await pool.query('SELECT 1 FROM subjects WHERE lower(name)=lower($1) AND key!=$2', [b.name, cur.key])).rows[0]) return res.status(400).json({ error: 'A subject with this name already exists' });
  if (!active && !(await pool.query('SELECT 1 FROM subjects WHERE active=1 AND key!=$1', [cur.key])).rows[0]) return res.status(400).json({ error: 'Keep at least one subject visible' });
  await pool.query('UPDATE subjects SET name=$1, per=$2, color=$3, active=$4 WHERE key=$5', [b.name, b.per, b.color || cur.color, active, cur.key]);
  res.json({ ok: true });
}));
app.delete('/api/cc/subjects/:key', ...A, wrap(async (req, res) => {
  if ((await pool.query('SELECT 1 FROM questions WHERE subject=$1', [req.params.key])).rows[0]) return res.status(400).json({ error: 'This subject has questions. Hide it instead, so history and reports stay intact.' });
  if (!(await pool.query('SELECT 1 FROM subjects WHERE active=1 AND key!=$1', [req.params.key])).rows[0]) return res.status(400).json({ error: 'Keep at least one subject visible' });
  await pool.query('DELETE FROM subjects WHERE key=$1', [req.params.key]); res.json({ ok: true });
}));
app.get('/api/cc/settings', ...A, wrap(async (req, res) => res.json({
  retention_days: +(await getSet('retention_days', 7)), default_points: +(await getSet('default_points', 10)), solution_hours: +(await getSet('solution_hours', 48)),
  theme: await getSet('theme', 'auto'), greeting: await getSet('greeting', ''), decor: await getSet('decor', 'lights,particles,hat'),
  max_qty: +(await getSet('max_qty', 25)), announcement: await getSet('announcement', ''),
  key_preview: '••••••••••••' + JWT_SECRET.slice(-4) })));
app.post('/api/cc/settings', ...A, wrap(async (req, res) => {
  const r = Math.round(+req.body.retention_days), p = Math.round(+req.body.default_points), h = Math.round(+req.body.solution_hours);
  if (!(r >= 1 && r <= 365)) return res.status(400).json({ error: 'Retention must be 1-365 days' });
  if (!(p >= 0 && p <= 1000)) return res.status(400).json({ error: 'Points must be 0-1000' });
  if (!(h >= 1 && h <= 720)) return res.status(400).json({ error: 'Deadline must be 1-720 hours' });
  const mq = Math.round(+req.body.max_qty || 25);
  if (!(mq >= 1 && mq <= 200)) return res.status(400).json({ error: 'Max questions per post must be 1-200' });
  await setSet('theme', ['auto', 'default', 'christmas', 'newyear'].includes(req.body.theme) ? req.body.theme : 'auto');
  await setSet('greeting', String(req.body.greeting || '').slice(0, 160));
  await setSet('decor', String(req.body.decor || '').split(',').filter(x => ['lights', 'particles', 'hat'].includes(x)).join(','));
  await setSet('max_qty', mq); await setSet('retention_days', r); await setSet('default_points', p);
  await setSet('solution_hours', h); await setSet('announcement', String(req.body.announcement || '').slice(0, 200));
  res.json({ ok: true });
}));
// Backup = JSON snapshot (Neon has its own PITR; SQLite .backup doesn't apply)
app.get('/api/cc/backup', ...A, wrap(async (req, res) => {
  const tables = ['users', 'subjects', 'settings', 'questions', 'challenges', 'comments', 'docs', 'media'], out = {};
  const binSkip = { questions: 'id,user_id,username,subject,note,status,points,qty,credit,created_at,expires_at,due_at,solved_at', docs: 'id,name,filename,mime,size,visible,created_at', media: 'id,name,mime,created_at' };
  for (const t of tables) out[t] = (await pool.query(`SELECT ${binSkip[t] || '*'} FROM ${t} ORDER BY 1`)).rows;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="grindsync-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.send(JSON.stringify(out, null, 2));
}));
app.post('/api/cc/rotate-key', ...A, wrap(async (req, res) => {
  JWT_SECRET = crypto.randomBytes(32).toString('hex'); await setSet('jwt_secret', JWT_SECRET);
  setCookie(res, await userById(req.u.id)); res.json({ ok: true });
}));
app.post('/api/cc/password', ...A, wrap(async (req, res) => {
  const u = await userById(req.u.id), n = String(req.body.new || '');
  if (!(await bcrypt.compare(String(req.body.current || ''), u.hash))) return res.status(400).json({ error: 'Current password is wrong' });
  if (n.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
  await pool.query('UPDATE users SET hash=$1 WHERE id=$2', [await bcrypt.hash(n, 10), u.id]); res.json({ ok: true });
}));
const DOC = 'id, name, filename, mime, size, visible, created_at AS "createdAt"';
app.get('/api/cc/docs', ...A, wrap(async (req, res) => res.json((await pool.query(`SELECT ${DOC} FROM docs ORDER BY id DESC`)).rows)));
app.post('/api/cc/docs', ...A, docUp.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file' });
  const fn = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  await pool.query('INSERT INTO docs(name,filename,mime,size,data,visible,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [String(req.body.name || fn).slice(0, 100), fn, req.file.mimetype, req.file.size, req.file.buffer, req.body.visible === 'false' ? 0 : 1, Date.now()]);
  res.json({ ok: true });
}));
app.post('/api/cc/docs/:id/toggle', ...A, wrap(async (req, res) => { await pool.query('UPDATE docs SET visible=1-visible WHERE id=$1', [+req.params.id]); res.json({ ok: true }); }));
app.delete('/api/cc/docs/:id', ...A, wrap(async (req, res) => { await pool.query('DELETE FROM docs WHERE id=$1', [+req.params.id]); res.json({ ok: true }); }));
app.get('/api/docs', auth, wrap(async (req, res) => res.json((await pool.query(`SELECT ${DOC} FROM docs WHERE visible=1 ORDER BY id DESC`)).rows)));
app.get('/api/docs/:id/file', auth, wrap(async (req, res) => {
  const d = (await pool.query('SELECT * FROM docs WHERE id=$1', [+req.params.id])).rows[0];
  if (!d || (!d.visible && !req.u.admin)) return res.status(404).end();
  res.set({ 'Content-Type': d.mime || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.filename)}` }).send(d.data);
}));

// ---- Updates ----
app.get('/api/updates', auth, wrap(async (req, res) => res.json({ md: await getSet('updates_md', ''), updatedAt: +(await getSet('updates_at', 0)) })));
app.post('/api/cc/updates', ...A, wrap(async (req, res) => {
  if (req.body.reset) { await pool.query("DELETE FROM settings WHERE key IN ('updates_md','updates_at')"); return res.json({ ok: true }); }
  const md = String(req.body.md || '').slice(0, 50000).trim();
  if (!md) { await pool.query("DELETE FROM settings WHERE key IN ('updates_md','updates_at')"); return res.json({ ok: true }); }
  await setSet('updates_md', md); await setSet('updates_at', Date.now()); res.json({ ok: true });
}));
app.get('/api/cc/media', ...A, wrap(async (req, res) => res.json((await pool.query('SELECT id, name, mime, length(data) AS size FROM media ORDER BY id DESC')).rows.map(m => ({ ...m, url: '/media/' + m.id })))));
app.post('/api/cc/media', ...A, docUp.single('file'), wrap(async (req, res) => {
  const f = req.file; if (!f) return res.status(400).json({ error: 'Choose an image' });
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.mimetype)) return res.status(400).json({ error: 'Use PNG, JPG, WEBP or GIF' });
  let data = f.buffer, mime = f.mimetype;
  if (mime !== 'image/gif') { data = await sharp(f.buffer).rotate().resize({ width: 1400, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer(); mime = 'image/webp'; }
  else if (data.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'GIF must be under 3 MB' });
  const r = await pool.query('INSERT INTO media(name,mime,data,created_at) VALUES($1,$2,$3,$4) RETURNING id', [Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 80), mime, data, Date.now()]);
  res.json({ id: r.rows[0].id, url: '/media/' + r.rows[0].id });
}));
app.delete('/api/cc/media/:id', ...A, wrap(async (req, res) => { await pool.query('DELETE FROM media WHERE id=$1', [+req.params.id]); res.json({ ok: true }); }));
app.get('/media/:id', auth, wrap(async (req, res) => {
  const m = (await pool.query('SELECT mime,data FROM media WHERE id=$1', [+req.params.id])).rows[0]; if (!m) return res.status(404).end();
  res.set({ 'Content-Type': m.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' }).send(m.data);
}));

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: String(err.message).includes('Input buffer') ? 'That file is not a valid image' : 'Server error' }); });

// ---- Boot ----
(async () => {
  await pool.query(SCHEMA);
  await pool.query('ALTER TABLE questions ADD COLUMN IF NOT EXISTS qty INTEGER DEFAULT 1');
  await pool.query('ALTER TABLE questions ADD COLUMN IF NOT EXISTS credit REAL');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT');
  await pool.query('UPDATE questions SET credit=COALESCE(qty,1) WHERE credit IS NULL');
  if (!(await pool.query('SELECT 1 FROM subjects LIMIT 1')).rows[0]) {
    const seed = [['chemistry', 'Chemistry', 1, '#fbbf24'], ['physics', 'Physics', 1, '#6366f1'], ['mathsbio', 'Maths / Biology', 2, '#22c55e']];
    for (let i = 0; i < seed.length; i++) await pool.query('INSERT INTO subjects(key,name,per,color,pos) VALUES($1,$2,$3,$4,$5)', [...seed[i], i]);
  }
  JWT_SECRET = await getSet('jwt_secret');
  if (!JWT_SECRET) { JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'); await setSet('jwt_secret', JWT_SECRET); }
  if (!(await pool.query('SELECT 1 FROM users WHERE is_admin=1')).rows[0]) {
    await pool.query('INSERT INTO users(username,hash,is_admin,created_at) VALUES($1,$2,1,$3)', [ADMIN_USER.toLowerCase(), bcrypt.hashSync(ADMIN_PASS, 10), Date.now()]);
    console.log(`Admin created -> username: ${ADMIN_USER}  password: ${ADMIN_PASS}`);
  }
  await sweep(); setInterval(() => sweep().catch(console.error), 10 * 60 * 1000);
  const server = app.listen(PORT, '0.0.0.0', () => console.log(`GrindSync running on port ${PORT} | db: Neon`));
  const stop = async () => { server.close(); try { await pool.end(); } catch {} process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
})().catch(err => { console.error('Boot failed:', err); process.exit(1); });
