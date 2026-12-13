/*
 * Client portal API — /api/portal
 *
 * Clients sign up and sign in (phone number + password) at /book, see the equipment list with
 * live availability, book instantly when items are free, and see / cancel ONLY their own bookings.
 *
 * Safety:
 *  • Client sign-in tokens are signed with a different key from staff tokens, so a client token can
 *    never open the staff app or the staff API (and the other way round).
 *  • Prices, deposits and discounts always come from the database — never from the client's phone.
 *  • An existing client record can only be claimed online when BOTH its phone and Ghana Card match.
 *  • Every sign-up, booking and cancellation is written to the Activity Log.
 */
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { availabilityFor, TODAY } = require('./availability');
const { getRules, discountFor } = require('../middleware/pricing');
const { normalizeGhanaCard, normalizePhone } = require('../middleware/clientRules');
const { note, ref, money } = require('../middleware/activity');

const SECRET = (process.env.JWT_SECRET || 'change_this_secret') + ':client-portal';
const PICKUP_TIMES = [];
for (let m = 6 * 60; m < 19 * 60; m += 30) PICKUP_TIMES.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
const RETURN_TIME = '19:00';
const MAX_OPEN_BOOKINGS = 5;      // per client, online, not yet picked up
const MAX_DAYS = 30;              // longest online booking
const MAX_AHEAD_DAYS = 365;       // how far ahead clients can book

router.param('id', (req, res, next, id) => /^\d{1,9}$/.test(id) ? next() : res.status(404).json({ error: 'Not found' }));

// ─── Small helpers ───────────────────────────────────────────────────────────
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}$/;
// Phone numbers compared by digits only (older records may be stored as 0241234567 or 024-123-4567)
const PHONE_EQ = col => `regexp_replace(${col}, '\\D', '', 'g')`;
const digits = p => String(p || '').replace(/\D/g, '');
const asClient = c => ({ id: null, username: 'client:' + c.phone, name: c.name, role: 'client' });   // for the Activity Log

// Simple limits on sign-up / sign-in attempts per device
const HITS = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(), h = HITS.get(key);
  if (!h || now - h.first > windowMs) { HITS.set(key, { n: 1, first: now }); return false; }
  h.n++;
  if (HITS.size > 5000) for (const [k, v] of HITS) if (now - v.first > windowMs) HITS.delete(k);
  return h.n > max;
}

function signClient(acct) {
  return jwt.sign({ cid: acct.client_id, tv: acct.token_version, kind: 'client' }, SECRET, { expiresIn: '30d' });
}

// Signed-in client only. Re-checks the account on every request, so switching it off works at once.
async function requireClient(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Please sign in' });
  let p;
  try { p = jwt.verify(token, SECRET); } catch { return res.status(401).json({ error: 'Please sign in again' }); }
  if (p.kind !== 'client' || !p.cid) return res.status(401).json({ error: 'Please sign in again' });
  const { rows: [c] } = await db.query(
    `SELECT c.id, c.name, c.phone, c.email, c.ghana_card, a.active, a.token_version
     FROM client_accounts a JOIN clients c ON c.id = a.client_id WHERE a.client_id=$1`, [p.cid]);
  if (!c || !c.active || c.token_version !== p.tv)
    return res.status(401).json({ error: c && !c.active ? 'Your online account has been switched off. Please call us.' : 'Please sign in again' });
  req.client = c;
  next();
}

// ─── Sign up / sign in ───────────────────────────────────────────────────────
// POST /api/portal/signup { name, phone, ghana_card, email?, password }
router.post('/signup', async (req, res) => {
  if (limited('signup|' + req.ip, 10, 60 * 60 * 1000))
    return res.status(429).json({ error: 'Too many sign-ups from this device. Please try again later.' });
  const b = req.body || {};
  const name = String(b.name || '').trim().replace(/\s+/g, ' ');
  const phone = normalizePhone(b.phone);
  const card = normalizeGhanaCard(b.ghana_card);
  const email = String(b.email || '').trim().toLowerCase() || null;
  const password = typeof b.password === 'string' ? b.password : '';
  if (name.length < 3) return res.status(400).json({ error: 'Enter your full name' });
  if (!phone) return res.status(400).json({ error: 'Enter a valid Ghana phone number, e.g. 024 123 4567' });
  if (!card) return res.status(400).json({ error: 'Enter your Ghana Card number, e.g. GHA-123456789-0' });
  if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'That email address is not valid' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['portal-signup']);   // one sign-up at a time
    const { rows: [taken] } = await c.query(
      `SELECT 1 FROM client_accounts a JOIN clients c ON c.id = a.client_id WHERE ${PHONE_EQ('c.phone')} = $1 OR c.ghana_card = $2`, [digits(phone), card]);
    if (taken) throw httpErr(409, 'An online account already exists for this phone number or Ghana Card. Please sign in.');

    const { rows: byCard } = await c.query('SELECT * FROM clients WHERE ghana_card = $1', [card]);
    const { rows: byPhone } = await c.query(`SELECT * FROM clients WHERE ${PHONE_EQ('phone')} = $1`, [digits(phone)]);
    let client, claimed = false;
    const both = byCard.find(x => digits(x.phone) === digits(phone));
    if (both) { client = both; claimed = true; }                                     // returning client — both match
    else if (byCard.length) throw httpErr(409, 'This Ghana Card is already registered with us under a different phone number. Please call us on 0241 334 486 to update it.');
    else if (byPhone.length && byPhone.some(x => x.ghana_card))
      throw httpErr(409, 'This phone number is already registered with us under a different Ghana Card. Please call us on 0241 334 486.');
    else if (byPhone.length) { client = byPhone[0]; claimed = true;                  // record with this phone but no card yet
      await c.query('UPDATE clients SET ghana_card=$1 WHERE id=$2', [card, client.id]); }
    else {
      const { rows: [n] } = await c.query(
        `INSERT INTO clients (name, phone, ghana_card, email, notes) VALUES ($1,$2,$3,$4,'Signed up online') RETURNING *`,
        [name, phone, card, email]);
      client = n;
    }
    if (claimed && email && !client.email) await c.query('UPDATE clients SET email=$1 WHERE id=$2', [email, client.id]);
    const { rows: [acct] } = await c.query(
      `INSERT INTO client_accounts (client_id, password, last_login_at) VALUES ($1,$2,NOW()) RETURNING *`,
      [client.id, await bcrypt.hash(password, 10)]);
    await c.query('COMMIT');
    note(res, { user: asClient({ ...client, phone }), action: 'client_signup', entity: 'client', entity_id: client.id, client_id: client.id,
      summary: claimed ? `${client.name} created an online account (linked to their existing client record)` : `${name} signed up online as a new client` });
    res.status(201).json({ token: signClient(acct), client: { id: client.id, name: client.name, phone, email: email || client.email || null } });
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ error: 'This Ghana Card is already registered. Please sign in or call us.' });
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong — please try again' });
  } finally { c.release(); }
});

// POST /api/portal/login { phone, password }
router.post('/login', async (req, res) => {
  const phone = normalizePhone((req.body || {}).phone);
  const password = typeof (req.body || {}).password === 'string' ? req.body.password : '';
  if (!phone || !password) return res.status(400).json({ error: 'Enter your phone number and password' });
  const key = 'login|' + req.ip + '|' + phone;
  const h = HITS.get(key);
  if (h && h.n >= 8 && Date.now() - h.first < 15 * 60 * 1000)
    return res.status(429).json({ error: 'Too many wrong attempts. Wait 15 minutes, or call us to reset your password.' });
  const { rows: [a] } = await db.query(
    `SELECT a.*, c.name, c.phone, c.email FROM client_accounts a JOIN clients c ON c.id = a.client_id WHERE ${PHONE_EQ('c.phone')} = $1 LIMIT 1`, [digits(phone)]);
  if (!a || !(await bcrypt.compare(password, a.password))) {
    limited(key, 1e9, 15 * 60 * 1000);
    note(res, { force: true, user: { id: null, username: 'client:' + phone, name: a ? a.name : null, role: 'client' }, action: 'client_login_failed',
      entity: 'client', entity_id: a && a.client_id, client_id: a && a.client_id, summary: `Failed client sign-in for ${phone}${a ? '' : ' (no account)'}` });
    return res.status(401).json({ error: 'Wrong phone number or password' });
  }
  if (!a.active) return res.status(403).json({ error: 'Your online account has been switched off. Please call us on 0241 334 486.' });
  HITS.delete(key);
  await db.query('UPDATE client_accounts SET last_login_at=NOW() WHERE client_id=$1', [a.client_id]);
  note(res, { user: asClient(a), action: 'client_login', entity: 'client', entity_id: a.client_id, client_id: a.client_id, summary: `${a.name} signed in to the client page` });
  res.json({ token: signClient(a), client: { id: a.client_id, name: a.name, phone: a.phone, email: a.email } });
});

// ─── The signed-in client's own details ──────────────────────────────────────
router.get('/me', requireClient, (req, res) => {
  const c = req.client;
  res.json({ id: c.id, name: c.name, phone: c.phone, email: c.email,
             ghana_card: c.ghana_card ? c.ghana_card.replace(/^(GHA-)\d{6}/, '$1••••••') : null });
});

// PATCH /api/portal/me { email?, current_password?, new_password? }
router.patch('/me', requireClient, async (req, res) => {
  const b = req.body || {}, c = req.client;
  if (b.email !== undefined) {
    const e = String(b.email || '').trim().toLowerCase();
    if (e && !EMAIL_RE.test(e)) return res.status(400).json({ error: 'That email address is not valid' });
    await db.query('UPDATE clients SET email=$1 WHERE id=$2', [e || null, c.id]);
  }
  if (b.new_password !== undefined) {
    if (String(b.new_password).length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
    const { rows: [a] } = await db.query('SELECT password FROM client_accounts WHERE client_id=$1', [c.id]);
    if (!(await bcrypt.compare(String(b.current_password || ''), a.password))) return res.status(400).json({ error: 'Your current password is wrong' });
    const { rows: [u] } = await db.query(
      'UPDATE client_accounts SET password=$1, token_version=token_version+1 WHERE client_id=$2 RETURNING *', [await bcrypt.hash(String(b.new_password), 10), c.id]);
    note(res, { user: asClient(c), action: 'client_password_change', entity: 'client', entity_id: c.id, client_id: c.id, summary: `${c.name} changed their online password` });
    return res.json({ ok: true, token: signClient(u) });
  }
  res.json({ ok: true });
});

// ─── Equipment list & availability (signed-in clients) ───────────────────────
router.get('/equipment', requireClient, async (req, res) => {
  const { rows } = await db.query(
    `SELECT e.id, e.name, e.category, e.price, e.deposit, e.total,
            (p.equipment_id IS NOT NULL) AS has_photo,
            COALESCE(FLOOR(EXTRACT(EPOCH FROM p.updated_at))::bigint, 0) AS photo_v
     FROM equipment e LEFT JOIN equipment_photos p ON p.equipment_id = e.id
     WHERE NOT e.archived ORDER BY e.category, e.name`);
  res.json(rows);
});

const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !isNaN(Date.parse(d));
// GET /api/portal/availability?from=YYYY-MM-DD&to=YYYY-MM-DD → { today, free: { equipmentId: qty } }
router.get('/availability', requireClient, async (req, res) => {
  const { from, to } = req.query;
  if (!isDate(from) || !isDate(to) || to < from) return res.status(400).json({ error: 'Choose valid dates' });
  const { map, today } = await availabilityFor(db, from, to);
  const free = {}; for (const [id, a] of map) free[id] = a.free;     // numbers only — never other people's bookings
  res.json({ today, free });
});

router.get('/discount-rules', requireClient, async (req, res) => res.json(await getRules(db)));

// ─── Bookings ────────────────────────────────────────────────────────────────
async function myRentals(clientId, onlyId = null) {
  const { rows } = await db.query(
    `SELECT id, start_date, end_date, pickup_time, return_time, days, status, source, subtotal, gross_amount, extras,
            discount_pct, discount_amt, deposit_amt, total_paid, notes, created_at
     FROM rentals WHERE client_id=$1 ${onlyId ? 'AND id=$2' : ''} ORDER BY start_date DESC, id DESC LIMIT 200`,
    onlyId ? [clientId, onlyId] : [clientId]);
  if (!rows.length) return [];
  const ids = rows.map(r => r.id);
  const [{ rows: items }, { rows: pays }] = await Promise.all([
    db.query(`SELECT re.rental_id, re.equipment_id, re.qty, re.unit_price, re.unit_deposit, e.name, e.category,
                     (p.equipment_id IS NOT NULL) AS has_photo, COALESCE(FLOOR(EXTRACT(EPOCH FROM p.updated_at))::bigint, 0) AS photo_v
              FROM rental_equipment re JOIN equipment e ON e.id = re.equipment_id
              LEFT JOIN equipment_photos p ON p.equipment_id = e.id
              WHERE re.rental_id = ANY($1::int[]) ORDER BY re.id`, [ids]),
    db.query(`SELECT rental_id, amount, method, reference, paid_at FROM payments WHERE rental_id = ANY($1::int[]) ORDER BY paid_at`, [ids])]);
  const by = (list) => list.reduce((m, x) => ((m[x.rental_id] = m[x.rental_id] || []).push(x), m), {});
  const bi = by(items), bp = by(pays);
  return rows.map(r => ({ ...r, equipment: bi[r.id] || [], payments: bp[r.id] || [] }));
}

router.get('/bookings', requireClient, async (req, res) => res.json(await myRentals(req.client.id)));
router.get('/bookings/:id', requireClient, async (req, res) => {
  const [r] = await myRentals(req.client.id, +req.params.id);
  if (!r) return res.status(404).json({ error: 'Booking not found' });
  res.json(r);
});

// POST /api/portal/bookings { request_id, rental_date, return_date, pickup_time, equipment:[{equipment_id, qty}], notes }
router.post('/bookings', requireClient, async (req, res) => {
  const b = req.body || {}, me = req.client;
  const request_id = String(b.request_id || '').slice(0, 80) || null;
  if (request_id) {
    const { rows: [dup] } = await db.query('SELECT id FROM rentals WHERE request_id=$1 AND client_id=$2', [request_id, me.id]);
    if (dup) { const [r] = await myRentals(me.id, dup.id); return res.json({ ...r, duplicate: true }); }
  }
  const start = b.rental_date, end = b.return_date || b.rental_date;
  const pickup = b.pickup_time || '08:00';
  const notes = String(b.notes || '').trim().slice(0, 500) || null;
  const c = await db.connect();
  try {
    if (!isDate(start) || !isDate(end)) throw httpErr(400, 'Choose your pickup and return dates');
    if (end < start) throw httpErr(400, 'The return date cannot be before the pickup date');
    if (!PICKUP_TIMES.includes(pickup)) throw httpErr(400, 'Choose a pickup time between 6:00 AM and 6:30 PM');
    const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
    if (days > MAX_DAYS) throw httpErr(400, `Online bookings can be up to ${MAX_DAYS} days. For longer rentals please call us.`);
    if (!me.ghana_card || !me.phone) throw httpErr(400, 'Your Ghana Card and phone number are needed before booking. Please call us.');
    const want = new Map();
    for (const it of (Array.isArray(b.equipment) ? b.equipment : [])) {
      const id = parseInt(it.equipment_id), qty = parseInt(it.qty) || 1;
      if (!id || qty < 1 || qty > 50) throw httpErr(400, 'Check the items and quantities in your booking');
      want.set(id, (want.get(id) || 0) + qty);
    }
    if (!want.size) throw httpErr(400, 'Add at least one item to your booking');

    await c.query('BEGIN');
    const { rows: [{ today, now_hm }] } = await c.query(
      `SELECT ${TODAY}::text AS today, to_char(NOW() AT TIME ZONE 'Africa/Accra', 'HH24:MI') AS now_hm`);
    if (start < today) throw httpErr(400, 'The pickup date cannot be in the past');
    if (start === today && pickup <= now_hm) throw httpErr(400, 'That pickup time has already passed today — choose a later time or another day');
    if ((Date.parse(start) - Date.parse(today)) / 86400000 > MAX_AHEAD_DAYS) throw httpErr(400, 'Bookings can be made up to one year ahead');
    const { rows: [open] } = await c.query(
      `SELECT COUNT(*)::int AS n FROM rentals WHERE client_id=$1 AND status='booked' AND source='online'`, [me.id]);
    if (open.n >= MAX_OPEN_BOOKINGS)
      throw httpErr(400, `You already have ${open.n} upcoming online bookings. Please pick those up or cancel one first, or call us.`);

    // Lock the items so two people can't grab the last unit at the same moment
    const { rows: eq } = await c.query(
      `SELECT id, name, price, deposit FROM equipment WHERE id = ANY($1::int[]) AND NOT archived FOR UPDATE`, [[...want.keys()]]);
    if (eq.length !== want.size) throw httpErr(400, 'One of the items is no longer available to book');
    const { map } = await availabilityFor(c, start, end);
    for (const e of eq) {
      const free = (map.get(e.id) || {}).free || 0;
      if (want.get(e.id) > free) throw httpErr(409, free ? `Only ${free} × ${e.name} free for those dates` : `${e.name} is already booked for those dates`);
    }
    let gross = 0, deposit = 0;
    for (const e of eq) { gross += +e.price * want.get(e.id) * days; deposit += +e.deposit * want.get(e.id); }
    const disc = discountFor(gross, await getRules(c));
    const { rows: [r] } = await c.query(
      `INSERT INTO rentals (client_id, start_date, end_date, days, status, subtotal, gross_amount, discount_pct, discount_amt,
                            deposit_amt, pickup_time, return_time, notes, request_id, source)
       VALUES ($1,$2,$3,$4,'booked',$5,$6,$7,$8,$9,$10,$11,$12,$13,'online') RETURNING id`,
      [me.id, start, end, days, disc.net, disc.gross, disc.pct, disc.amount, Math.round(deposit * 100) / 100, pickup, RETURN_TIME, notes, request_id]);
    for (const e of eq)
      await c.query('INSERT INTO rental_equipment (rental_id, equipment_id, qty, unit_price, unit_deposit) VALUES ($1,$2,$3,$4,$5)',
        [r.id, e.id, want.get(e.id), e.price, e.deposit]);
    await c.query('COMMIT');

    const items = eq.map(e => (want.get(e.id) > 1 ? want.get(e.id) + ' × ' : '') + e.name).join(', ');
    note(res, { user: asClient(me), action: 'booking_create', entity: 'rental', entity_id: r.id, client_id: me.id,
      summary: `🌐 ${me.name} booked online ${ref(r.id)}: ${items} · ${start === end ? start : start + ' → ' + end} · ${money(disc.net)}` });
    // Email the booking confirmation if email is switched on and the client has an email
    if (me.email) {
      try {
        const email = require('../lib/email');
        if (email.configured()) {
          const full = await require('../lib/scheduler').loadRental(r.id);
          email.send({ ...email.invoiceEmail(full), to: me.email, kind: 'invoice', rental_id: r.id, client_id: me.id }).catch(() => {});
        }
      } catch {}
    }
    const [made] = await myRentals(me.id, r.id);
    res.status(201).json(made);
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (err.code === '23505' && request_id) {
      const { rows: [dup] } = await db.query('SELECT id FROM rentals WHERE request_id=$1 AND client_id=$2', [request_id, me.id]);
      if (dup) { const [r] = await myRentals(me.id, dup.id); return res.json({ ...r, duplicate: true }); }
    }
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong — please try again' });
  } finally { c.release(); }
});

// POST /api/portal/bookings/:id/cancel — own booking, not yet picked up
router.post('/bookings/:id/cancel', requireClient, async (req, res) => {
  const me = req.client;
  const { rows: [r] } = await db.query(
    `UPDATE rentals SET status='cancelled' WHERE id=$1 AND client_id=$2 AND status='booked' RETURNING id, total_paid, start_date`,
    [req.params.id, me.id]);
  if (!r) return res.status(400).json({ error: 'Only your bookings that have not been picked up can be cancelled' });
  await db.query(`UPDATE rental_changes SET status='withdrawn', decided_at=NOW(), decision_note='Client cancelled the booking'
                  WHERE rental_id=$1 AND status='pending'`, [r.id]).catch(() => {});
  note(res, { user: asClient(me), action: 'booking_cancel', entity: 'rental', entity_id: r.id, client_id: me.id,
    summary: `🌐 ${me.name} cancelled their booking ${ref(r.id)} online${+r.total_paid ? ` — ${money(r.total_paid)} was paid on it (refund or keep as agreed)` : ''}` });
  res.json({ ok: true, paid: +r.total_paid });
});

module.exports = router;
