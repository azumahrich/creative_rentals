-- Uplink Creative Media (rental app) — PostgreSQL schema
-- Run once: psql -d creative_rentals -f db/schema.sql

-- ─── Extensions ──────────────────────────────────────────────────────────────

-- ─── Users ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id          SERIAL PRIMARY KEY,
  username    TEXT UNIQUE NOT NULL,
  password    TEXT NOT NULL,             -- bcrypt hash
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'staff',
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Default admin user is created automatically by server.js on first start

-- Roles: superadmin (controls admins & users) > admin (manages staff) > staff
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('superadmin','admin','staff'));
-- Upgrade older databases: the first admin account becomes the Super Admin
UPDATE users SET role = 'superadmin'
WHERE id = (SELECT MIN(id) FROM users WHERE role = 'admin')
  AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'superadmin');

-- ─── Clients ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS clients (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  phone       TEXT,
  email       TEXT,
  company     TEXT,
  id_number   TEXT,
  ghana_card  TEXT,
  notes       TEXT,
  joined      DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Equipment ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS equipment (
  id          SERIAL PRIMARY KEY,
  serial      TEXT,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL,
  price       NUMERIC(12,2) NOT NULL DEFAULT 0,
  deposit     NUMERIC(12,2) NOT NULL DEFAULT 0,
  available   INTEGER NOT NULL DEFAULT 1,
  total       INTEGER NOT NULL DEFAULT 1,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Removed items are archived (hidden) so past invoices & reports keep their details
ALTER TABLE equipment ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE equipment DROP CONSTRAINT IF EXISTS equipment_serial_key;
CREATE UNIQUE INDEX IF NOT EXISTS equipment_serial_live ON equipment(serial) WHERE NOT archived;

-- One-time flags (e.g. so equipment is only seeded on the very first start,
-- and never comes back after an admin clears it)
CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT);

-- Seed equipment (first start only)
INSERT INTO equipment (serial, name, category, price, deposit, available, total)
SELECT * FROM (VALUES
  ('SN-CR001', 'Sony A7 IV Body', 'Camera', 45, 300, 4, 4),
  ('SN-CR002', 'Canon EOS R5', 'Camera', 55, 400, 2, 2),
  ('SN-CR003', 'Nikon Z9 Body', 'Camera', 65, 450, 2, 2),
  ('SN-CR004', 'Fujifilm GFX 100S', 'Camera', 80, 600, 1, 1),
  ('SN-CR005', 'DJI Ronin 4D', 'Cinema Camera', 120, 800, 2, 2),
  ('SN-CR006', 'Sony FX3', 'Cinema Camera', 95, 600, 1, 1),
  ('SN-CR007', 'Blackmagic URSA Mini 12K', 'Cinema Camera', 110, 750, 1, 1),
  ('SN-CR008', 'Canon 24-70mm f/2.8L', 'Lens', 25, 150, 5, 5),
  ('SN-CR009', 'Sony 85mm f/1.4 GM', 'Lens', 20, 120, 3, 3),
  ('SN-CR010', 'Sigma 35mm f/1.4 Art', 'Lens', 15, 90, 3, 3),
  ('SN-CR011', 'Canon 70-200mm f/2.8L', 'Lens', 28, 160, 2, 2),
  ('SN-CR012', 'Laowa 12mm f/2.8 Zero-D', 'Lens', 18, 100, 2, 2),
  ('SN-CR013', 'DJI Mavic 3 Pro', 'Drone', 60, 500, 2, 2),
  ('SN-CR014', 'DJI Air 3', 'Drone', 40, 350, 1, 1),
  ('SN-CR015', 'Godox SL200W LED', 'Lighting', 15, 80, 6, 6),
  ('SN-CR016', 'Profoto B10 Plus', 'Lighting', 30, 200, 4, 4),
  ('SN-CR017', 'Aputure 600d Pro', 'Lighting', 35, 220, 2, 2),
  ('SN-CR018', 'Nanlite Forza 500B', 'Lighting', 22, 130, 3, 3),
  ('SN-CR019', 'Sennheiser MKH 416', 'Audio', 18, 100, 3, 3),
  ('SN-CR020', 'Zoom H6 Recorder', 'Audio', 12, 60, 4, 4),
  ('SN-CR021', 'Rode NTG5 Shotgun', 'Audio', 16, 90, 3, 3),
  ('SN-CR022', 'Sound Devices MixPre-6', 'Audio', 25, 140, 2, 2),
  ('SN-CR023', 'GlideCam XR-4000', 'Stabilizer', 22, 120, 2, 2),
  ('SN-CR024', 'DJI RS 3 Pro', 'Stabilizer', 28, 150, 2, 2),
  ('SN-CR025', 'Movi Pro Gimbal', 'Stabilizer', 35, 200, 1, 1),
  ('SN-CR026', 'Atomos Shogun 7', 'Monitor/Recorder', 20, 120, 3, 3),
  ('SN-CR027', 'SmallHD 702 Touch', 'Monitor/Recorder', 15, 90, 4, 4),
  ('SN-CR028', 'Pelican 1510 Case', 'Accessories', 8, 40, 6, 6),
  ('SN-CR029', 'V-Mount Battery Kit', 'Accessories', 10, 50, 5, 5),
  ('SN-CR030', 'C-Stand Kit (5pc)', 'Accessories', 12, 60, 4, 4)
) AS v(serial,name,category,price,deposit,available,total)
WHERE NOT EXISTS (SELECT 1 FROM equipment)
  AND NOT EXISTS (SELECT 1 FROM app_meta WHERE key = 'equipment_seeded');
INSERT INTO app_meta (key, value) VALUES ('equipment_seeded', NOW()::text) ON CONFLICT (key) DO NOTHING;

-- ─── Equipment photos ────────────────────────────────────────────────────────
-- Stored in the database because the web server's disk is wiped on each deploy
CREATE TABLE IF NOT EXISTS equipment_photos (
  equipment_id INTEGER PRIMARY KEY REFERENCES equipment(id) ON DELETE CASCADE,
  mime         TEXT NOT NULL,
  data         BYTEA NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Rentals ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS rentals (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
  start_date   DATE NOT NULL,
  end_date     DATE NOT NULL,
  days         INTEGER NOT NULL DEFAULT 1,
  status       TEXT NOT NULL DEFAULT 'active',
  subtotal     NUMERIC(12,2) NOT NULL DEFAULT 0,
  deposit_amt  NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_paid   NUMERIC(12,2) NOT NULL DEFAULT 0,
  pickup_time  TEXT,
  return_time  TEXT,
  notes        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Rental Equipment (junction) ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS rental_equipment (
  id           SERIAL PRIMARY KEY,
  rental_id    INTEGER NOT NULL REFERENCES rentals(id) ON DELETE CASCADE,
  equipment_id INTEGER NOT NULL REFERENCES equipment(id) ON DELETE RESTRICT,
  qty          INTEGER NOT NULL DEFAULT 1,
  unit_price   NUMERIC(12,2) NOT NULL DEFAULT 0,
  unit_deposit NUMERIC(12,2) NOT NULL DEFAULT 0
);

-- ─── Payments ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS payments (
  id          SERIAL PRIMARY KEY,
  rental_id   INTEGER NOT NULL REFERENCES rentals(id) ON DELETE CASCADE,
  amount      NUMERIC(12,2) NOT NULL,
  method      TEXT NOT NULL DEFAULT 'cash' CHECK (method IN ('cash','momo','bank_transfer','cheque','other')),
  reference   TEXT,
  note        TEXT,
  paid_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Indexes ─────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_rentals_client   ON rentals(client_id);
CREATE INDEX IF NOT EXISTS idx_rentals_status   ON rentals(status);
CREATE INDEX IF NOT EXISTS idx_rentals_dates    ON rentals(start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_re_rental        ON rental_equipment(rental_id);
CREATE INDEX IF NOT EXISTS idx_payments_rental  ON payments(rental_id);
CREATE INDEX IF NOT EXISTS idx_re_equipment     ON rental_equipment(equipment_id);

-- ─── Advance bookings ────────────────────────────────────────────────────────
-- 'booked' = reserved for a future date; doesn't take stock until picked up
ALTER TABLE rentals DROP CONSTRAINT IF EXISTS rentals_status_check;
ALTER TABLE rentals ADD CONSTRAINT rentals_status_check
  CHECK (status IN ('booked','active','returned','overdue','cancelled'));

-- One-time upgrade: rentals entered for a FUTURE date before bookings existed were
-- saved as 'active' and took stock immediately. Turn them into bookings and put the stock back.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_meta WHERE key = 'bookings_upgrade_v1') THEN
    UPDATE equipment e SET available = LEAST(e.total, e.available + x.qty)
    FROM (SELECT re.equipment_id, SUM(re.qty)::int AS qty
          FROM rentals r JOIN rental_equipment re ON re.rental_id = r.id
          WHERE r.status = 'active' AND r.start_date > (NOW() AT TIME ZONE 'Africa/Accra')::date
          GROUP BY re.equipment_id) x
    WHERE e.id = x.equipment_id;
    UPDATE rentals SET status = 'booked'
    WHERE status = 'active' AND start_date > (NOW() AT TIME ZONE 'Africa/Accra')::date;
    INSERT INTO app_meta (key, value) VALUES ('bookings_upgrade_v1', NOW()::text);
  END IF;
END $$;

-- ─── Activity log (Super Admin) ──────────────────────────────────────────────
-- Who did what, when, from which device. Entries can't be edited or deleted
-- (enforced by the database itself); only entries older than 2 years are tidied away.
CREATE TABLE IF NOT EXISTS activity_log (
  id         BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  user_id    INTEGER,
  username   TEXT,
  user_name  TEXT,
  role       TEXT,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  INTEGER,
  client_id  INTEGER,
  summary    TEXT NOT NULL,
  changes    JSONB,
  ip         TEXT,
  device     TEXT
);
CREATE INDEX IF NOT EXISTS idx_activity_at     ON activity_log(at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_user   ON activity_log(user_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_client ON activity_log(client_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_entity ON activity_log(entity, entity_id);

CREATE OR REPLACE FUNCTION activity_log_protect() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.at < NOW() - INTERVAL '2 years' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Activity log entries cannot be changed or deleted';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS activity_log_no_edit ON activity_log;
CREATE TRIGGER activity_log_no_edit BEFORE UPDATE OR DELETE ON activity_log
  FOR EACH ROW EXECUTE FUNCTION activity_log_protect();
DELETE FROM activity_log WHERE at < NOW() - INTERVAL '2 years';

-- When each person last signed in / was last active
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at  TIMESTAMPTZ;

-- ─── Discounts ───────────────────────────────────────────────────────────────
-- subtotal = what the client pays for the rental AFTER discount (so balances and reports
-- keep working). gross_amount = before discount. Older rentals had no discount.
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS gross_amount NUMERIC(12,2);
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS discount_pct NUMERIC(5,2)  NOT NULL DEFAULT 0;
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS discount_amt NUMERIC(12,2) NOT NULL DEFAULT 0;
UPDATE rentals SET gross_amount = subtotal WHERE gross_amount IS NULL;
-- Default rule: under GH₵ 1,000 → no discount, GH₵ 1,000–1,500 → 5% off, above GH₵ 1,500 → 8% off
INSERT INTO app_meta (key, value)
VALUES ('discount_rules', '{"enabled":true,"min_amount":1000,"threshold":1500,"low_pct":5,"high_pct":8}')
ON CONFLICT (key) DO NOTHING;

-- ─── Expenses ────────────────────────────────────────────────────────────────
-- Business costs (fuel, repairs, rent, electricity…). Deducted from revenue in Reports.
CREATE TABLE IF NOT EXISTS expenses (
  id              SERIAL PRIMARY KEY,
  spent_on        DATE NOT NULL DEFAULT CURRENT_DATE,
  category        TEXT NOT NULL,
  description     TEXT NOT NULL,
  amount          NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  method          TEXT NOT NULL DEFAULT 'cash',
  paid_to         TEXT,
  reference       TEXT,
  equipment_id    INTEGER REFERENCES equipment(id) ON DELETE SET NULL,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by_name TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(spent_on);
CREATE INDEX IF NOT EXISTS idx_expenses_eq   ON expenses(equipment_id);

-- ─── Email (Resend) ──────────────────────────────────────────────────────────
-- Staff/admin email address — used for "Forgot password" links and the daily summary
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;

-- Every email the app sends (or tries to). dedupe_key stops automatic emails being sent twice.
CREATE TABLE IF NOT EXISTS email_log (
  id          SERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  kind        TEXT NOT NULL,              -- invoice | return_reminder | overdue | summary | password_reset | test
  dedupe_key  TEXT UNIQUE,
  to_addr     TEXT NOT NULL,
  subject     TEXT NOT NULL,
  rental_id   INTEGER,
  client_id   INTEGER,
  user_id     INTEGER,
  status      TEXT NOT NULL DEFAULT 'sending',   -- sending | sent | failed
  provider_id TEXT,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS email_log_at_idx     ON email_log (at DESC);
CREATE INDEX IF NOT EXISTS email_log_rental_idx ON email_log (rental_id);

-- One-time "Forgot password" links (only a hash of the link is stored)
CREATE TABLE IF NOT EXISTS password_resets (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  ip          TEXT
);
DELETE FROM password_resets WHERE created_at < NOW() - INTERVAL '30 days';

-- Which emails are switched on (Super Admin → Settings → Email)
INSERT INTO app_meta (key, value)
VALUES ('email_settings', '{"reminders":true,"overdue":true,"summary":true,"summary_to":"","reply_to":"creativerentals25@gmail.com","summary_time":"19:30"}')
ON CONFLICT (key) DO NOTHING;

-- ─── Double-save protection ──────────────────────────────────────────────────
-- The app sends a one-time ID with each new payment / rental / expense. If the same save
-- arrives twice (double tap, slow connection, retry) the second one is recognised and not stored again.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS request_id TEXT;
ALTER TABLE rentals  ADD COLUMN IF NOT EXISTS request_id TEXT;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS request_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS payments_request_id_uq ON payments (request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS rentals_request_id_uq  ON rentals  (request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS expenses_request_id_uq ON expenses (request_id) WHERE request_id IS NOT NULL;

-- ─── Permanent delete needs Super Admin approval ─────────────────────────────
-- Admins ask for a rental to be deleted (with a reason); only the Super Admin can approve.
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS delete_requested_at      TIMESTAMPTZ;
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS delete_requested_by      INTEGER;
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS delete_requested_by_name TEXT;
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS delete_reason            TEXT;

-- ─── Booking changes need Super Admin approval ───────────────────────────────
-- Staff/admins propose a change to a booking (dates, time, items, client, notes); it only takes
-- effect when the Super Admin approves it. Super Admin edits apply straight away (recorded here too).
CREATE TABLE IF NOT EXISTS rental_changes (
  id               SERIAL PRIMARY KEY,
  rental_id        INTEGER NOT NULL REFERENCES rentals(id) ON DELETE CASCADE,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn','applied')),
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  requested_by     INTEGER,
  requested_by_name TEXT,
  reason           TEXT,
  proposed         JSONB NOT NULL,        -- the full new booking (client, dates, time, items, notes)
  summary          TEXT,                  -- short "what changes" line
  changes          JSONB,                 -- [{field, from, to}]
  decided_at       TIMESTAMPTZ,
  decided_by       INTEGER,
  decided_by_name  TEXT,
  decision_note    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS rental_changes_one_pending ON rental_changes (rental_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS rental_changes_rental_idx ON rental_changes (rental_id, id DESC);

-- ─── Extra permission: staff who may add new clients ─────────────────────────
-- Off by default. An admin switches it on per staff member (Users page). They can add clients
-- but still can't edit or delete them, and still see Ghana Card / phone masked afterwards.
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_add_clients BOOLEAN NOT NULL DEFAULT FALSE;

-- ─── Client portal (clients sign up / sign in at /book and book online) ──────
-- One online account per client record. Clients sign in with their phone number + password.
CREATE TABLE IF NOT EXISTS client_accounts (
  client_id      INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  password       TEXT NOT NULL,                 -- bcrypt hash
  active         BOOLEAN NOT NULL DEFAULT TRUE, -- admins can switch online access off
  token_version  INTEGER NOT NULL DEFAULT 0,    -- bumped on password reset / switch-off → signs the client out everywhere
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at  TIMESTAMPTZ
);
-- Where a rental came from: 'staff' (made in the app) or 'online' (client booked it at /book)
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'staff';
CREATE INDEX IF NOT EXISTS rentals_client_idx ON rentals (client_id, id DESC);

-- ─── Quotes (Super Admin) ────────────────────────────────────────────────────
-- Manual quotations for clients: equipment lines or custom lines (transport, operator…), any price,
-- optional discount and deposit. An accepted quote can be turned into a booking.
CREATE TABLE IF NOT EXISTS quotes (
  id              SERIAL PRIMARY KEY,
  client_id       INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  client_name     TEXT NOT NULL,
  client_phone    TEXT,
  client_email    TEXT,
  issue_date      DATE NOT NULL DEFAULT CURRENT_DATE,
  valid_until     DATE,
  start_date      DATE,                  -- rental period (optional)
  end_date        DATE,
  pickup_time     TEXT,
  items           JSONB NOT NULL DEFAULT '[]',   -- [{equipment_id|null, description, qty, days, unit_price, unit_deposit}]
  subtotal        NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount_type   TEXT NOT NULL DEFAULT 'none' CHECK (discount_type IN ('none','pct','amount')),
  discount_value  NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount_amt    NUMERIC(12,2) NOT NULL DEFAULT 0,
  deposit         NUMERIC(12,2) NOT NULL DEFAULT 0,
  total           NUMERIC(12,2) NOT NULL DEFAULT 0,   -- after discount, without deposit
  notes           TEXT,
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','accepted','declined','converted')),
  rental_id       INTEGER REFERENCES rentals(id) ON DELETE SET NULL,
  created_by      INTEGER,
  created_by_name TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS quotes_created_idx ON quotes (id DESC);
-- Which quote a booking came from
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS quote_id INTEGER;
-- Other charges on a booking that aren't equipment (from a quote: transport, operator, delivery…)
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS extras     JSONB NOT NULL DEFAULT '[]';
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS extras_amt NUMERIC(12,2) NOT NULL DEFAULT 0;
-- Quotes are for event services (coverage, video, drone, sound…): event details, tax, advance, terms
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS event_name     TEXT;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS event_type     TEXT;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS event_date     DATE;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS event_end_date DATE;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS event_time     TEXT;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS venue          TEXT;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS tax_label      TEXT;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS tax_pct        NUMERIC(6,2) NOT NULL DEFAULT 0;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS tax_amt        NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS advance_pct    NUMERIC(6,2) NOT NULL DEFAULT 0;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS advance_amt    NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS terms          TEXT;
