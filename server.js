require('dotenv').config();
const express = require('express'), Database = require('better-sqlite3'), bcrypt = require('bcryptjs'),
  jwt = require('jsonwebtoken'), cookie = require('cookie-parser'), multer = require('multer'),
  sharp = require('sharp'), PDF = require('pdfkit'), crypto = require('crypto'), path = require('path'), fs = require('fs');
const { PORT = 3000, ADMIN_USER = 'admin', ADMIN_PASS = 'admin123', DB_FILE = 'data.sqlite', ADMIN_PATH = '/control-center' } = process.env;
const CC = /^\/[a-z0-9_-]{3,40}$/i.test(ADMIN_PATH) ? ADMIN_PATH : '/control-center'; // secret URL of the admin console (not linked from anywhere)
const ON_RENDER = !!process.env.RENDER; // Render sets this automatically
if (ON_RENDER && ADMIN_PASS === 'admin123') { console.error('\n!!! Refusing to start: set a real ADMIN_PASS in the Render dashboard (Environment). The default password is public.\n'); process.exit(1); }
const DAY = 864e5, PALETTE = ['#06b6d4', '#f43f5e', '#a855f7', '#f97316', '#ec4899', '#22c55e', '#eab308'];

// ---- Database (one file, created automatically) ----
fs.mkdirSync(path.dirname(path.resolve(DB_FILE)), { recursive: true });
if (ON_RENDER && !path.resolve(DB_FILE).startsWith('/var/data'))
  console.warn('\n!!! WARNING: the database is NOT on a persistent disk. ALL DATA WILL BE LOST on every deploy/restart.\n!!! Attach a disk at /var/data and set DB_FILE=/var/data/data.sqlite (see render.yaml)\n');
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL'); db.pragma('busy_timeout = 5000');
sharp.cache(false); sharp.concurrency(1); // keep memory low on small Render instances
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, hash TEXT, is_admin INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS subjects(key TEXT PRIMARY KEY, name TEXT, per INTEGER DEFAULT 1, color TEXT, pos INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS docs(id INTEGER PRIMARY KEY, name TEXT, filename TEXT, mime TEXT, size INTEGER, data BLOB, visible INTEGER DEFAULT 1, created_at INTEGER);
CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY, user_id INTEGER, username TEXT, subject TEXT, note TEXT,
  q BLOB, s BLOB, qh TEXT UNIQUE, status TEXT DEFAULT 'live', points INTEGER DEFAULT 0,
  created_at INTEGER, expires_at INTEGER, due_at INTEGER, solved_at INTEGER);
CREATE INDEX IF NOT EXISTS i_q_user ON questions(user_id, created_at);
CREATE TABLE IF NOT EXISTS challenges(question_id INTEGER, user_id INTEGER, created_at INTEGER, PRIMARY KEY(question_id, user_id));
CREATE TABLE IF NOT EXISTS media(id INTEGER PRIMARY KEY, name TEXT, mime TEXT, data BLOB, created_at INTEGER);`);
if (!db.prepare('PRAGMA table_info(questions)').all().some(c => c.name === 'qty')) db.exec('ALTER TABLE questions ADD COLUMN qty INTEGER DEFAULT 1'); // questions clubbed per post
// XP is now computed from the questions table (no per-subject columns), so admins can add subjects freely.
// credit = how many "questions" a post counts as: qty / subject.per (Maths/Biology: 2 questions count as 1).
if (!db.prepare('PRAGMA table_info(questions)').all().some(c => c.name === 'credit')) db.exec('ALTER TABLE questions ADD COLUMN credit REAL');
db.exec('UPDATE questions SET credit=COALESCE(qty,1) WHERE credit IS NULL');
if (!db.prepare('SELECT 1 FROM subjects').get()) {
  const ins = db.prepare('INSERT INTO subjects(key,name,per,color,pos) VALUES(?,?,?,?,?)');
  [['chemistry', 'Chemistry', 1, '#fbbf24'], ['physics', 'Physics', 1, '#6366f1'], ['mathsbio', 'Maths / Biology', 2, '#22c55e']].forEach((x, i) => ins.run(...x, i));
}
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'avatar')) db.exec('ALTER TABLE users ADD COLUMN avatar TEXT'); // "style|seed", rendered by DiceBear in the browser
const getSet = (k, d) => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? d;
const setSet = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
let JWT_SECRET = getSet('jwt_secret'); // signing key lives in the DB; rotate from the control center
if (!JWT_SECRET) { JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'); setSet('jwt_secret', JWT_SECRET); }

// Overdue challenged questions lose their points; images older than the retention window are wiped
// (the row stays, so the 2-year reports keep their history).
const sweep = () => {
  const now = Date.now();
  for (const r of db.prepare("SELECT id,user_id,subject,points FROM questions WHERE status='challenged' AND due_at<=?").all(now)) {
    db.prepare("UPDATE questions SET status='forfeited' WHERE id=?").run(r.id); // forfeited posts no longer count towards XP
  }
  db.prepare('UPDATE questions SET q=NULL, s=NULL WHERE expires_at<=? AND (q IS NOT NULL OR s IS NOT NULL)').run(now);
};
sweep(); setInterval(sweep, 10 * 60 * 1000);

// ---- Helpers ----
const app = express();
app.set('trust proxy', 1);
app.get('/healthz', (req, res) => { db.prepare('SELECT 1').get(); res.send('ok'); }); // Render health check
app.disable('x-powered-by');
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' }); next(); });
app.use(express.json({ limit: '100kb' }), cookie(), express.static('public', { maxAge: '1h' }));
// Tiny in-memory brute-force guard (single instance): 10 failed logins per IP per 15 minutes, 20 sign-ups per IP per hour.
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
const ptsOf = id => Object.fromEntries(db.prepare("SELECT subject, SUM(points) p FROM questions WHERE user_id=? AND status!='forfeited' GROUP BY subject").all(id).map(r => [r.subject, r.p]));
const pack = u => ({ username: u.username, avatar: u.avatar || null, admin: !!u.is_admin, home: u.is_admin ? CC : undefined, points: ptsOf(u.id), announcement: getSet('announcement', ''),
  theme: getSet('theme', 'auto'), greeting: getSet('greeting', ''), decor: getSet('decor', 'lights,particles,hat'), maxQty: +getSet('max_qty', 25), xpPer: +getSet('default_points', 10) });
const compress = b => sharp(b).rotate().resize({ width: 1200, withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const userById = id => db.prepare('SELECT * FROM users WHERE id=?').get(id);
const needFor = () => Math.floor((db.prepare('SELECT COUNT(*) n FROM users WHERE is_admin=0').get().n - 1) / 2) + 1; // majority of the players except the poster (the admin does not play)
const NOT_ADMIN_Q = 'user_id NOT IN (SELECT id FROM users WHERE is_admin=1)';
const subjRow = r => ({ key: r.key, name: r.name, per: r.per, color: r.color, active: !!r.active });
const allSubjects = () => db.prepare('SELECT * FROM subjects ORDER BY pos, rowid').all().map(subjRow);
const subjOrNull = k => (k && db.prepare('SELECT 1 FROM subjects WHERE key=?').get(String(k))) ? String(k) : null;

// ---- Auth ----
app.post('/api/register', wrap(async (req, res) => {
  const { username = '', password = '' } = req.body;
  if (tooMany('r' + req.ip, 20, 3600e3)) return res.status(429).json({ error: 'Too many sign-ups from this network. Try again later.' });
  note('r' + req.ip);
  if (!/^[a-z0-9_]{3,20}$/i.test(username)) return res.status(400).json({ error: 'Username: 3-20 letters, numbers or _' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const name = username.toLowerCase();
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(name)) return res.status(400).json({ error: 'Username taken' });
  const r = db.prepare('INSERT INTO users(username,hash,created_at) VALUES(?,?,?)').run(name, await bcrypt.hash(password, 10), Date.now());
  const u = userById(r.lastInsertRowid); setCookie(res, u); res.json(pack(u));
}));
app.post('/api/login', wrap(async (req, res) => {
  if (tooMany('l' + req.ip, 10, 15 * 60e3)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(req.body.username || '').toLowerCase());
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.hash))) { note('l' + req.ip); return res.status(400).json({ error: 'Wrong username or password' }); }
  setCookie(res, u); res.json(pack(u));
}));
app.post('/api/logout', (req, res) => { res.clearCookie('t'); res.json({ ok: true }); });
const AV_STYLES = ['adventurer', 'avataaars', 'big-ears', 'big-smile', 'lorelei', 'micah', 'miniavs', 'notionists', 'open-peeps', 'personas', 'fun-emoji', 'bottts', 'pixel-art', 'thumbs'];
app.post('/api/avatar', auth, playerOnly, (req, res) => {
  const style = String(req.body.style || ''), seed = String(req.body.seed || '').trim();
  if (!AV_STYLES.includes(style) || !/^[\w -]{1,30}$/.test(seed)) return res.status(400).json({ error: 'Pick an avatar from the list' });
  db.prepare('UPDATE users SET avatar=? WHERE id=?').run(style + '|' + seed, req.u.id); res.json({ ok: true, avatar: style + '|' + seed });
});
app.get('/api/me', auth, (req, res) => { const u = userById(req.u.id); u ? res.json(pack(u)) : res.status(401).json({ error: 'Login required' }); });

// ---- Questions: players post (the admin does not play); points are instant; the crowd can challenge ----
app.get('/api/subjects', auth, (req, res) => res.json(allSubjects()));
app.post('/api/questions', auth, playerOnly, upload.fields([{ name: 'q', maxCount: 1 }, { name: 's', maxCount: 1 }]), wrap(async (req, res) => {
  const { subject, note = '' } = req.body, f = req.files || {}, qty = Math.round(+req.body.qty || 1), maxQ = +getSet('max_qty', 25);
  const sj = db.prepare('SELECT * FROM subjects WHERE key=? AND active=1').get(String(subject));
  if (!sj) return res.status(400).json({ error: 'Pick a subject' });
  if (!f.q) return res.status(400).json({ error: 'Upload the question image' });
  if (!(qty >= 1 && qty <= maxQ)) return res.status(400).json({ error: `You can register 1 to ${maxQ} questions at a time` });
  const q = await compress(f.q[0].buffer), s = f.s ? await compress(f.s[0].buffer) : null, qh = sha(q);
  if (db.prepare('SELECT 1 FROM questions WHERE qh=?').get(qh)) return res.status(400).json({ error: 'This question was already posted' });
  const now = Date.now(), credit = qty / (sj.per || 1), pts = Math.round(credit * +getSet('default_points', 10)); // XP for the whole set
  db.transaction(() => {
    db.prepare('INSERT INTO questions(user_id,username,subject,note,q,s,qh,status,points,created_at,expires_at,solved_at,qty,credit) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(req.u.id, req.u.name, sj.key, note.slice(0, 200), q, s, qh, s ? 'verified' : 'live', pts, now, now + (+getSet('retention_days', 7)) * DAY, s ? now : null, qty, credit);
  })();
  res.json({ ok: true });
}));
app.get('/api/questions', auth, (req, res) => {
  sweep();
  const mine = req.query.scope === 'mine' ? 1 : 0, sub = subjOrNull(req.query.subject);
  const rows = db.prepare(`SELECT id, user_id, username, (SELECT avatar FROM users WHERE id=questions.user_id) AS avatar, subject, note, status, points, qty, credit, created_at AS createdAt, expires_at AS expiresAt, due_at AS dueAt,
    (q IS NOT NULL) AS hasQ, (s IS NOT NULL) AS hasS,
    (SELECT COUNT(*) FROM challenges c WHERE c.question_id=questions.id) AS ch,
    EXISTS(SELECT 1 FROM challenges c WHERE c.question_id=questions.id AND c.user_id=?) AS iCh
    FROM questions WHERE ${NOT_ADMIN_Q} AND (?=0 OR user_id=?) AND (? IS NULL OR subject=?) ORDER BY id DESC LIMIT 100`).all(req.u.id, mine, req.u.id, sub, sub);
  res.json({ need: needFor(), items: rows.map(r => ({ ...r, mine: r.user_id === req.u.id, iCh: !!r.iCh })) });
});
app.post('/api/questions/:id/challenge', auth, playerOnly, (req, res) => {
  const id = +req.params.id, q = db.prepare('SELECT * FROM questions WHERE id=?').get(id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  if (q.user_id === req.u.id) return res.status(400).json({ error: "You can't challenge your own question" });
  if (q.status !== 'live') return res.status(400).json({ error: 'This question can no longer be challenged' });
  const has = db.prepare('SELECT 1 FROM challenges WHERE question_id=? AND user_id=?').get(id, req.u.id);
  if (has) db.prepare('DELETE FROM challenges WHERE question_id=? AND user_id=?').run(id, req.u.id);
  else db.prepare('INSERT INTO challenges VALUES(?,?,?)').run(id, req.u.id, Date.now());
  const n = db.prepare('SELECT COUNT(*) n FROM challenges WHERE question_id=?').get(id).n;
  if (n >= needFor()) { // majority reached: the poster now owes the solution
    const now = Date.now();
    db.prepare("UPDATE questions SET status='challenged', due_at=? WHERE id=?").run(now + (+getSet('solution_hours', 48)) * 36e5, id);
  }
  res.json({ ok: true });
});
app.post('/api/questions/:id/solution', auth, playerOnly, upload.single('s'), wrap(async (req, res) => {
  sweep();
  const q = db.prepare('SELECT * FROM questions WHERE id=?').get(+req.params.id);
  if (!q || q.user_id !== req.u.id) return res.status(404).json({ error: 'Not found' });
  if (!['live', 'challenged'].includes(q.status)) return res.status(400).json({ error: 'No solution needed for this question' });
  if (!req.file) return res.status(400).json({ error: 'Choose the solution image' });
  db.prepare("UPDATE questions SET s=?, status='verified', solved_at=? WHERE id=?").run(await compress(req.file.buffer), Date.now(), q.id);
  res.json({ ok: true });
}));
app.get('/api/img/:id/:w', auth, (req, res) => {
  const r = db.prepare('SELECT q,s FROM questions WHERE id=?').get(+req.params.id), b = r && (req.params.w === 's' ? r.s : r.q);
  if (!b) return res.status(404).end();
  res.type('jpeg').send(b);
});

// ---- Leaderboard & reports ----
app.get('/api/leaderboard/:subject', auth, (req, res) => {
  const k = req.params.subject;
  if (k !== 'all' && !subjOrNull(k)) return res.status(400).json({ error: 'Bad subject' });
  res.json(db.prepare(`SELECT u.username, u.avatar, COALESCE(SUM(q.points),0) AS points, COALESCE(SUM(q.credit),0) AS solved
    FROM users u LEFT JOIN questions q ON q.user_id=u.id AND q.status!='forfeited' AND (?='all' OR q.subject=?)
    WHERE u.is_admin=0 GROUP BY u.id ORDER BY points DESC, u.id LIMIT 50`).all(k, k)); // the admin never appears: not a player
});
app.get('/api/report', auth, (req, res) => { // questions per day, from the player's join date, up to 2 years back
  const who = String(req.query.who || 'me'), now = Date.now(); let uid = null, join;
  if (who === 'all') join = db.prepare('SELECT MIN(created_at) m FROM users WHERE is_admin=0').get().m;
  else {
    const u = who === 'me' ? userById(req.u.id) : db.prepare('SELECT * FROM users WHERE username=? AND is_admin=0').get(who.toLowerCase());
    if (!u) return res.status(404).json({ error: 'Player not found' });
    uid = u.id; join = u.created_at;
  }
  const start = Math.max(join || now, now - 730 * DAY);
  const days = db.prepare(`SELECT date(created_at/1000,'unixepoch') d, subject s, SUM(credit) n
    FROM questions WHERE status!='forfeited' AND created_at>=? AND (? IS NULL OR user_id=?) AND ${NOT_ADMIN_Q} GROUP BY d, subject`).all(start, uid, uid);
  res.json({ start, days, subjects: allSubjects(), players: db.prepare('SELECT username FROM users WHERE is_admin=0 ORDER BY username').all().map(x => x.username) });
});

// ---- PDF of my questions, built on the fly ----
app.get('/api/pdf', auth, playerOnly, (req, res) => {
  const qs = db.prepare('SELECT * FROM questions WHERE user_id=? ORDER BY id DESC').all(req.u.id), SN = Object.fromEntries(allSubjects().map(x => [x.key, x.name]));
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
});

// ---- Control center (secret URL, see ADMIN_PATH): subjects, settings, keys and documents. No approve/reject: the crowd decides. ----
const docUp = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const A = [auth, adminOnly];
app.get(CC, (req, res) => res.set('X-Robots-Tag', 'noindex, nofollow').set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'views', 'control-center.html'))); // not under /public, so it has no guessable static URL
const subjIn = b => ({ name: String(b.name ?? '').trim().slice(0, 30), per: Math.round(+b.per || 1), color: /^#[0-9a-f]{6}$/i.test(b.color) ? b.color.toLowerCase() : null });
app.get('/api/cc/subjects', ...A, (req, res) => res.json(db.prepare('SELECT s.*, (SELECT COUNT(*) FROM questions q WHERE q.subject=s.key) AS used FROM subjects s ORDER BY pos, rowid').all().map(r => ({ ...subjRow(r), used: r.used }))));
app.post('/api/cc/subjects', ...A, (req, res) => {
  const b = subjIn(req.body);
  if (!b.name) return res.status(400).json({ error: 'Give the subject a name' });
  if (!(b.per >= 1 && b.per <= 20)) return res.status(400).json({ error: '"Questions that count as 1" must be 1-20' });
  if (db.prepare('SELECT 1 FROM subjects WHERE lower(name)=lower(?)').get(b.name)) return res.status(400).json({ error: 'A subject with this name already exists' });
  let key = b.name.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20) || 'subject', k = key, i = 1;
  while (k === 'all' || db.prepare('SELECT 1 FROM subjects WHERE key=?').get(k)) k = key + ++i;
  const n = db.prepare('SELECT COUNT(*) n, COALESCE(MAX(pos),-1)+1 p FROM subjects').get();
  db.prepare('INSERT INTO subjects(key,name,per,color,pos) VALUES(?,?,?,?,?)').run(k, b.name, b.per, b.color || PALETTE[n.n % PALETTE.length], n.p);
  res.json({ ok: true });
});
app.put('/api/cc/subjects/:key', ...A, (req, res) => {
  const cur = db.prepare('SELECT * FROM subjects WHERE key=?').get(req.params.key);
  if (!cur) return res.status(404).json({ error: 'Subject not found' });
  const b = subjIn({ name: cur.name, per: cur.per, color: cur.color, ...req.body }), active = req.body.active === undefined ? cur.active : (req.body.active ? 1 : 0);
  if (!b.name) return res.status(400).json({ error: 'Give the subject a name' });
  if (!(b.per >= 1 && b.per <= 20)) return res.status(400).json({ error: '"Questions that count as 1" must be 1-20' });
  if (db.prepare('SELECT 1 FROM subjects WHERE lower(name)=lower(?) AND key!=?').get(b.name, cur.key)) return res.status(400).json({ error: 'A subject with this name already exists' });
  if (!active && !db.prepare('SELECT 1 FROM subjects WHERE active=1 AND key!=?').get(cur.key)) return res.status(400).json({ error: 'Keep at least one subject visible' });
  db.prepare('UPDATE subjects SET name=?, per=?, color=?, active=? WHERE key=?').run(b.name, b.per, b.color || cur.color, active, cur.key);
  res.json({ ok: true }); // the ratio only affects new posts; old posts keep the credit they were posted with
});
app.delete('/api/cc/subjects/:key', ...A, (req, res) => {
  if (db.prepare('SELECT 1 FROM questions WHERE subject=?').get(req.params.key)) return res.status(400).json({ error: 'This subject has questions. Hide it instead, so history and reports stay intact.' });
  if (!db.prepare('SELECT 1 FROM subjects WHERE active=1 AND key!=?').get(req.params.key)) return res.status(400).json({ error: 'Keep at least one subject visible' });
  db.prepare('DELETE FROM subjects WHERE key=?').run(req.params.key); res.json({ ok: true });
});
app.get('/api/cc/settings', ...A, (req, res) => res.json({
  retention_days: +getSet('retention_days', 7), default_points: +getSet('default_points', 10), solution_hours: +getSet('solution_hours', 48), theme: getSet('theme', 'auto'), greeting: getSet('greeting', ''), decor: getSet('decor', 'lights,particles,hat'), max_qty: +getSet('max_qty', 25),
  announcement: getSet('announcement', ''), key_preview: '••••••••••••' + JWT_SECRET.slice(-4) }));
app.post('/api/cc/settings', ...A, (req, res) => {
  const r = Math.round(+req.body.retention_days), p = Math.round(+req.body.default_points), h = Math.round(+req.body.solution_hours);
  if (!(r >= 1 && r <= 365)) return res.status(400).json({ error: 'Retention must be 1-365 days' });
  if (!(p >= 0 && p <= 1000)) return res.status(400).json({ error: 'Points must be 0-1000' });
  if (!(h >= 1 && h <= 720)) return res.status(400).json({ error: 'Deadline must be 1-720 hours' });
  const mq = Math.round(+req.body.max_qty || 25);
  if (!(mq >= 1 && mq <= 200)) return res.status(400).json({ error: 'Max questions per post must be 1-200' });
  setSet('theme', ['auto', 'default', 'christmas', 'newyear'].includes(req.body.theme) ? req.body.theme : 'auto'); setSet('greeting', String(req.body.greeting || '').slice(0, 160));
  setSet('decor', String(req.body.decor || '').split(',').filter(x => ['lights', 'particles', 'hat'].includes(x)).join(',')); setSet('max_qty', mq);
  setSet('retention_days', r); setSet('default_points', p); setSet('solution_hours', h); setSet('announcement', String(req.body.announcement || '').slice(0, 200));
  res.json({ ok: true });
});
app.get('/api/cc/backup', ...A, wrap(async (req, res) => { // consistent snapshot, safe while the app is running
  const f = path.join(require('os').tmpdir(), `bk-${Date.now()}.sqlite`);
  await db.backup(f);
  res.download(f, `grindsync-backup-${new Date().toISOString().slice(0, 10)}.sqlite`, () => fs.unlink(f, () => {}));
}));
app.post('/api/cc/rotate-key', ...A, (req, res) => {
  JWT_SECRET = crypto.randomBytes(32).toString('hex'); setSet('jwt_secret', JWT_SECRET);
  setCookie(res, userById(req.u.id)); res.json({ ok: true });
});
app.post('/api/cc/password', ...A, wrap(async (req, res) => {
  const u = userById(req.u.id), n = String(req.body.new || '');
  if (!(await bcrypt.compare(String(req.body.current || ''), u.hash))) return res.status(400).json({ error: 'Current password is wrong' });
  if (n.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
  db.prepare('UPDATE users SET hash=? WHERE id=?').run(await bcrypt.hash(n, 10), u.id); res.json({ ok: true });
}));
const DOC = 'id, name, filename, mime, size, visible, created_at AS createdAt';
app.get('/api/cc/docs', ...A, (req, res) => res.json(db.prepare(`SELECT ${DOC} FROM docs ORDER BY id DESC`).all()));
app.post('/api/cc/docs', ...A, docUp.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file' });
  const fn = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  db.prepare('INSERT INTO docs(name,filename,mime,size,data,visible,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(String(req.body.name || fn).slice(0, 100), fn, req.file.mimetype, req.file.size, req.file.buffer, req.body.visible === 'false' ? 0 : 1, Date.now());
  res.json({ ok: true });
});
app.post('/api/cc/docs/:id/toggle', ...A, (req, res) => { db.prepare('UPDATE docs SET visible=1-visible WHERE id=?').run(+req.params.id); res.json({ ok: true }); });
app.delete('/api/cc/docs/:id', ...A, (req, res) => { db.prepare('DELETE FROM docs WHERE id=?').run(+req.params.id); res.json({ ok: true }); });
app.get('/api/docs', auth, (req, res) => res.json(db.prepare(`SELECT ${DOC} FROM docs WHERE visible=1 ORDER BY id DESC`).all()));
app.get('/api/docs/:id/file', auth, (req, res) => {
  const d = db.prepare('SELECT * FROM docs WHERE id=?').get(+req.params.id);
  if (!d || (!d.visible && !req.u.admin)) return res.status(404).end();
  res.set({ 'Content-Type': d.mime || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.filename)}` }).send(d.data);
});

// ---- "What's new" panel (bell): shows ONLY what the admin publishes from the control center; empty until then ----
app.get('/api/updates', auth, (req, res) => res.json({ md: getSet('updates_md', ''), updatedAt: +getSet('updates_at', 0) }));
app.post('/api/cc/updates', ...A, (req, res) => {
  if (req.body.reset) { db.prepare("DELETE FROM settings WHERE key IN ('updates_md','updates_at')").run(); return res.json({ ok: true }); } // clear = empty bell
  const md = String(req.body.md || '').slice(0, 50000).trim();
  if (!md) { db.prepare("DELETE FROM settings WHERE key IN ('updates_md','updates_at')").run(); return res.json({ ok: true }); }
  setSet('updates_md', md); setSet('updates_at', Date.now()); res.json({ ok: true });
});
app.get('/api/cc/media', ...A, (req, res) => res.json(db.prepare('SELECT id, name, mime, length(data) AS size FROM media ORDER BY id DESC').all().map(m => ({ ...m, url: '/media/' + m.id }))));
app.post('/api/cc/media', ...A, docUp.single('file'), wrap(async (req, res) => {
  const f = req.file; if (!f) return res.status(400).json({ error: 'Choose an image' });
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.mimetype)) return res.status(400).json({ error: 'Use PNG, JPG, WEBP or GIF' });
  let data = f.buffer, mime = f.mimetype;
  if (mime !== 'image/gif') { data = await sharp(f.buffer).rotate().resize({ width: 1400, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer(); mime = 'image/webp'; }
  else if (data.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'GIF must be under 3 MB' });
  const r = db.prepare('INSERT INTO media(name,mime,data,created_at) VALUES(?,?,?,?)').run(Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 80), mime, data, Date.now());
  res.json({ id: r.lastInsertRowid, url: '/media/' + r.lastInsertRowid });
}));
app.delete('/api/cc/media/:id', ...A, (req, res) => { db.prepare('DELETE FROM media WHERE id=?').run(+req.params.id); res.json({ ok: true }); });
app.get('/media/:id', auth, (req, res) => {
  const m = db.prepare('SELECT mime,data FROM media WHERE id=?').get(+req.params.id); if (!m) return res.status(404).end();
  res.set({ 'Content-Type': m.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' }).send(m.data);
});

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: String(err.message).includes('Input buffer') ? 'That file is not a valid image' : 'Server error' }); });
if (!db.prepare('SELECT 1 FROM users WHERE is_admin=1').get()) {
  db.prepare('INSERT INTO users(username,hash,is_admin,created_at) VALUES(?,?,1,?)').run(ADMIN_USER.toLowerCase(), bcrypt.hashSync(ADMIN_PASS, 10), Date.now());
  console.log(`Admin created -> username: ${ADMIN_USER}  password: ${ADMIN_PASS}`);
}
const server = app.listen(PORT, '0.0.0.0', () => console.log(`GrindSync running on port ${PORT} | database: ${path.resolve(DB_FILE)}`));
const stop = () => { server.close(); try { db.pragma('wal_checkpoint(TRUNCATE)'); db.close(); } catch {} process.exit(0); }; // Render sends SIGTERM on deploy
process.on('SIGTERM', stop); process.on('SIGINT', stop);
