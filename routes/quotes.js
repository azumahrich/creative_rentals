/*
 * Quotes — Super Admin only.  /api/quotes
 * Quotations for event services — when a client wants to book Uplink Creative Media to cover an event
 * (photography, videography, drone, live streaming, sound…): event details, service lines, discount,
 * optional tax/levy, advance payment to secure the date, and editable terms.
 * Totals are always worked out here on the server.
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

// Check a quote and work out its totals. Returns { error } or { q }.
// Lines: { description, qty, unit, unit_price } → amount = qty × unit_price
// Total = subtotal − discount + tax.  Advance = advance % of the total (paid to confirm the date).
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

  // Event
  const txt = (v, n) => String(v || '').trim().slice(0, n) || null;
  q.event_name = txt(b.event_name, 150);
  q.event_type = txt(b.event_type, 60);
  q.event_date = isDate(b.event_date) ? b.event_date : null;
  q.event_end_date = isDate(b.event_end_date) ? b.event_end_date : null;
  if (q.event_end_date && (!q.event_date || q.event_end_date < q.event_date)) return { error: 'The event end date cannot be before the event date' };
  if (q.event_end_date === q.event_date) q.event_end_date = null;
  q.event_time = txt(b.event_time, 40);
  q.venue = txt(b.venue, 200);

  // Services
  const lines = Array.isArray(b.items) ? b.items : [];
  if (!lines.length) return { error: 'Add at least one service to the quote' };
  if (lines.length > 60) return { error: 'Too many lines' };
  q.items = [];
  for (const l of lines) {
    const description = String(l.description || '').trim().slice(0, 300);
    const qty = r2(l.qty), unit = String(l.unit || '').trim().slice(0, 30), unit_price = r2(l.unit_price);
    if (!description) return { error: 'Every line needs a description' };
    if (!(qty > 0) || qty > 100000) return { error: `Quantity must be more than 0 ("${description}")` };
    if (!(unit_price >= 0)) return { error: `Prices cannot be negative ("${description}")` };
    q.items.push({ description, qty, unit, unit_price, amount: r2(qty * unit_price) });
  }
  q.subtotal = r2(q.items.reduce((t, l) => t + l.amount, 0));
  q.discount_type = ['pct', 'amount'].includes(b.discount_type) ? b.discount_type : 'none';
  q.discount_value = q.discount_type === 'none' ? 0 : r2(b.discount_value);
  if (q.discount_value < 0) return { error: 'The discount cannot be negative' };
  if (q.discount_type === 'pct' && q.discount_value > 100) return { error: 'The discount cannot be more than 100%' };
  q.discount_amt = q.discount_type === 'pct' ? r2(q.subtotal * q.discount_value / 100) : q.discount_type === 'amount' ? q.discount_value : 0;
  if (q.discount_amt > q.subtotal) return { error: 'The discount cannot be more than the subtotal' };
  q.tax_pct = r2(b.tax_pct);
  if (q.tax_pct < 0 || q.tax_pct > 100) return { error: 'Tax must be between 0 and 100%' };
  q.tax_label = q.tax_pct ? (txt(b.tax_label, 60) || 'Tax') : null;
  q.tax_amt = r2((q.subtotal - q.discount_amt) * q.tax_pct / 100);
  q.total = r2(q.subtotal - q.discount_amt + q.tax_amt);
  q.advance_pct = r2(b.advance_pct);
  if (q.advance_pct < 0 || q.advance_pct > 100) return { error: 'The advance must be between 0 and 100%' };
  q.advance_amt = r2(q.total * q.advance_pct / 100);
  q.deposit = 0;
  q.notes = String(b.notes || '').trim().slice(0, 2000) || null;
  q.terms = String(b.terms || '').trim().slice(0, 3000) || null;
  return { q };
}

const COLS = ['client_id','client_name','client_phone','client_email','issue_date','valid_until','event_name','event_type','event_date',
  'event_end_date','event_time','venue','items','subtotal','discount_type','discount_value','discount_amt','tax_label','tax_pct','tax_amt',
  'total','advance_pct','advance_amt','deposit','notes','terms'];
const vals = q => COLS.map(c => c === 'items' ? JSON.stringify(q.items) : q[c]);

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
    `INSERT INTO quotes (${COLS.join(', ')}, created_by, created_by_name)
     VALUES (${COLS.map((_, i) => '$' + (i + 1)).join(',')}, $${COLS.length + 1}, $${COLS.length + 2}) RETURNING id`,
    [...vals(q), req.user.id, req.user.name]);
  note(res, { action: 'quote_create', entity: 'quote', entity_id: x.id, client_id: q.client_id,
    summary: `Created quote ${qref(x.id)} for ${q.client_name}${q.event_name ? ' — ' + q.event_name : ''} — ${money(q.total)}` });
  const { rows: [full] } = await db.query(`${SELECT} WHERE q.id=$1`, [x.id]);
  res.status(201).json(full);
});

router.put('/:id', async (req, res) => {
  const { rows: [cur] } = await db.query('SELECT * FROM quotes WHERE id=$1', [req.params.id]);
  if (!cur) return res.status(404).json({ error: 'Quote not found' });
  if (cur.status === 'converted') return res.status(400).json({ error: `${qref(cur.id)} is already a booking and can't be changed` });
  const { error, q } = await clean(req.body || {});
  if (error) return res.status(400).json({ error });
  await db.query(`UPDATE quotes SET ${COLS.map((c, i) => `${c}=$${i + 1}`).join(', ')}, updated_at=NOW() WHERE id=$${COLS.length + 1}`,
    [...vals(q), cur.id]);
  const changes = [];
  if (+cur.total !== q.total) changes.push({ field: 'Total', from: money(cur.total), to: money(q.total) });
  if ((cur.event_date ? String(cur.event_date) : null) !== q.event_date) changes.push({ field: 'Event date', from: cur.event_date || '(none)', to: q.event_date || '(none)' });
  if (cur.client_name !== q.client_name) changes.push({ field: 'Client', from: cur.client_name, to: q.client_name });
  note(res, { action: 'quote_update', entity: 'quote', entity_id: cur.id, client_id: q.client_id, changes,
    summary: `Edited quote ${qref(cur.id)} for ${q.client_name}${q.event_name ? ' — ' + q.event_name : ''}` });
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
