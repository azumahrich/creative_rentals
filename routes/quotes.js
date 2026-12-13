/*
 * Quotes — Super Admin only.  /api/quotes
 * Manual quotations: equipment lines and custom lines at any price, optional discount and deposit.
 * Totals are always worked out here on the server. An accepted quote becomes a booking through
 * POST /api/rentals with quote_id (see routes/rentals.js), which links the two.
 */
const router = require('express').Router();
const db = require('../db');
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
const { note, money } = require('../middleware/activity');
const { normalizePhone } = require('../middleware/clientRules');

router.use(requireAuth, requireSuperAdmin);
router.param('id', (req, res, next, id) => /^\d{1,9}$/.test(id) ? next() : res.status(404).json({ error: 'Not found' }));

const qref = id => 'Q-' + String(id).padStart(4, '0');
const r2 = n => Math.round((+n || 0) * 100) / 100;
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !isNaN(Date.parse(d));
const PICKUP_TIMES = [];
for (let m = 6 * 60; m < 19 * 60; m += 30) PICKUP_TIMES.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));

// Check a quote and work out its totals. Returns { error } or { q }.
async function clean(b) {
  const q = {};
  q.client_id = b.client_id ? parseInt(b.client_id) : null;
  if (q.client_id) {
    const { rows: [c] } = await db.query('SELECT id, name, phone, email FROM clients WHERE id=$1', [q.client_id]);
    if (!c) return { error: 'Client not found' };
    q.client_name = c.name; q.client_phone = c.phone; q.client_email = c.email;
  } else {
    q.client_name = String(b.client_name || '').trim().replace(/\s+/g, ' ');
    if (q.client_name.length < 2) return { error: 'Choose a client or type the client\'s name' };
    const p = String(b.client_phone || '').trim();
    q.client_phone = p ? (normalizePhone(p) || p) : null;
    q.client_email = String(b.client_email || '').trim().toLowerCase() || null;
  }
  q.issue_date = isDate(b.issue_date) ? b.issue_date : new Date().toISOString().slice(0, 10);
  q.valid_until = isDate(b.valid_until) ? b.valid_until : null;
  if (q.valid_until && q.valid_until < q.issue_date) return { error: '"Valid until" cannot be before the quote date' };
  q.start_date = isDate(b.start_date) ? b.start_date : null;
  q.end_date = isDate(b.end_date) ? b.end_date : q.start_date;
  if (q.start_date && q.end_date < q.start_date) return { error: 'The return date cannot be before the rental date' };
  q.pickup_time = PICKUP_TIMES.includes(b.pickup_time) ? b.pickup_time : null;

  const lines = Array.isArray(b.items) ? b.items : [];
  if (!lines.length) return { error: 'Add at least one line to the quote' };
  if (lines.length > 60) return { error: 'Too many lines' };
  q.items = [];
  const eqIds = lines.map(l => parseInt(l.equipment_id)).filter(Boolean);
  const eq = eqIds.length ? new Map((await db.query('SELECT id, name FROM equipment WHERE id = ANY($1::int[])', [eqIds])).rows.map(e => [e.id, e])) : new Map();
  for (const l of lines) {
    const equipment_id = parseInt(l.equipment_id) || null;
    if (equipment_id && !eq.has(equipment_id)) return { error: 'One of the equipment items no longer exists' };
    const description = String(l.description || (equipment_id ? eq.get(equipment_id).name : '')).trim().slice(0, 200);
    const qty = parseInt(l.qty) || 0, days = parseInt(l.days) || 0;
    const unit_price = r2(l.unit_price), unit_deposit = r2(l.unit_deposit);
    if (!description) return { error: 'Every line needs a description' };
    if (qty < 1 || qty > 1000) return { error: `Quantity must be at least 1 ("${description}")` };
    if (days < 1 || days > 366) return { error: `Days must be at least 1 ("${description}")` };
    if (!(unit_price >= 0) || !(unit_deposit >= 0)) return { error: `Prices cannot be negative ("${description}")` };
    q.items.push({ equipment_id, description, qty, days, unit_price, unit_deposit, amount: r2(qty * days * unit_price) });
  }
  q.subtotal = r2(q.items.reduce((s, l) => s + l.amount, 0));
  q.discount_type = ['pct', 'amount'].includes(b.discount_type) ? b.discount_type : 'none';
  q.discount_value = q.discount_type === 'none' ? 0 : r2(b.discount_value);
  if (q.discount_value < 0) return { error: 'The discount cannot be negative' };
  if (q.discount_type === 'pct' && q.discount_value > 100) return { error: 'The discount cannot be more than 100%' };
  q.discount_amt = q.discount_type === 'pct' ? r2(q.subtotal * q.discount_value / 100) : q.discount_type === 'amount' ? q.discount_value : 0;
  if (q.discount_amt > q.subtotal) return { error: 'The discount cannot be more than the subtotal' };
  q.deposit = r2(b.deposit);
  if (!(q.deposit >= 0)) return { error: 'The deposit cannot be negative' };
  q.total = r2(q.subtotal - q.discount_amt);
  q.notes = String(b.notes || '').trim().slice(0, 2000) || null;
  return { q };
}

const SELECT = `SELECT q.*, c.ghana_card AS client_ghana_card, r.status AS rental_status,
                       (q.status IN ('draft','sent') AND q.valid_until IS NOT NULL
                        AND q.valid_until < (NOW() AT TIME ZONE 'Africa/Accra')::date) AS expired
                FROM quotes q LEFT JOIN clients c ON c.id = q.client_id LEFT JOIN rentals r ON r.id = q.rental_id`;

router.get('/', async (req, res) => {
  const { rows } = await db.query(`${SELECT} ORDER BY q.id DESC LIMIT 1000`);
  res.json(rows);
});
router.get('/:id', async (req, res) => {
  const { rows: [q] } = await db.query(`${SELECT} WHERE q.id=$1`, [req.params.id]);
  if (!q) return res.status(404).json({ error: 'Quote not found' });
  res.json(q);
});

router.post('/', async (req, res) => {
  const { error, q } = await clean(req.body || {});
  if (error) return res.status(400).json({ error });
  const { rows: [x] } = await db.query(
    `INSERT INTO quotes (client_id, client_name, client_phone, client_email, issue_date, valid_until, start_date, end_date, pickup_time,
                         items, subtotal, discount_type, discount_value, discount_amt, deposit, total, notes, created_by, created_by_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
    [q.client_id, q.client_name, q.client_phone, q.client_email, q.issue_date, q.valid_until, q.start_date, q.end_date, q.pickup_time,
     JSON.stringify(q.items), q.subtotal, q.discount_type, q.discount_value, q.discount_amt, q.deposit, q.total, q.notes, req.user.id, req.user.name]);
  note(res, { action: 'quote_create', entity: 'quote', entity_id: x.id, client_id: q.client_id,
    summary: `Created quote ${qref(x.id)} for ${q.client_name} — ${money(q.total)}${q.deposit ? ' + deposit ' + money(q.deposit) : ''}` });
  const { rows: [full] } = await db.query(`${SELECT} WHERE q.id=$1`, [x.id]);
  res.status(201).json(full);
});

router.put('/:id', async (req, res) => {
  const { rows: [cur] } = await db.query('SELECT * FROM quotes WHERE id=$1', [req.params.id]);
  if (!cur) return res.status(404).json({ error: 'Quote not found' });
  if (cur.status === 'converted') return res.status(400).json({ error: `${qref(cur.id)} is already a booking and can't be changed` });
  const { error, q } = await clean(req.body || {});
  if (error) return res.status(400).json({ error });
  await db.query(
    `UPDATE quotes SET client_id=$1, client_name=$2, client_phone=$3, client_email=$4, issue_date=$5, valid_until=$6, start_date=$7, end_date=$8,
       pickup_time=$9, items=$10, subtotal=$11, discount_type=$12, discount_value=$13, discount_amt=$14, deposit=$15, total=$16, notes=$17, updated_at=NOW()
     WHERE id=$18`,
    [q.client_id, q.client_name, q.client_phone, q.client_email, q.issue_date, q.valid_until, q.start_date, q.end_date, q.pickup_time,
     JSON.stringify(q.items), q.subtotal, q.discount_type, q.discount_value, q.discount_amt, q.deposit, q.total, q.notes, cur.id]);
  const changes = [];
  if (+cur.total !== q.total) changes.push({ field: 'Total', from: money(cur.total), to: money(q.total) });
  if (+cur.deposit !== q.deposit) changes.push({ field: 'Deposit', from: money(cur.deposit), to: money(q.deposit) });
  if (cur.client_name !== q.client_name) changes.push({ field: 'Client', from: cur.client_name, to: q.client_name });
  note(res, { action: 'quote_update', entity: 'quote', entity_id: cur.id, client_id: q.client_id, changes,
    summary: `Edited quote ${qref(cur.id)} for ${q.client_name}` });
  const { rows: [full] } = await db.query(`${SELECT} WHERE q.id=$1`, [cur.id]);
  res.json(full);
});

// POST /api/quotes/:id/status { status: draft | sent | accepted | declined }
router.post('/:id/status', async (req, res) => {
  const status = String((req.body || {}).status || '');
  if (!['draft', 'sent', 'accepted', 'declined'].includes(status)) return res.status(400).json({ error: 'Unknown status' });
  const { rows: [cur] } = await db.query('SELECT id, status, client_id, client_name FROM quotes WHERE id=$1', [req.params.id]);
  if (!cur) return res.status(404).json({ error: 'Quote not found' });
  if (cur.status === 'converted') return res.status(400).json({ error: `${qref(cur.id)} is already a booking` });
  await db.query('UPDATE quotes SET status=$1, updated_at=NOW() WHERE id=$2', [status, cur.id]);
  const label = { draft: 'draft', sent: 'sent to the client', accepted: 'accepted', declined: 'declined' }[status];
  note(res, { action: 'quote_status', entity: 'quote', entity_id: cur.id, client_id: cur.client_id,
    changes: [{ field: 'Status', from: cur.status, to: status }], summary: `Marked quote ${qref(cur.id)} for ${cur.client_name} as ${label}` });
  res.json({ ok: true, status });
});

router.delete('/:id', async (req, res) => {
  const { rows: [cur] } = await db.query('DELETE FROM quotes WHERE id=$1 RETURNING id, client_id, client_name, total, status', [req.params.id]);
  if (!cur) return res.status(404).json({ error: 'Quote not found' });
  note(res, { action: 'quote_delete', entity: 'quote', entity_id: cur.id, client_id: cur.client_id,
    summary: `Deleted quote ${qref(cur.id)} for ${cur.client_name} (${money(cur.total)}, ${cur.status})` });
  res.json({ ok: true });
});

module.exports = router;
