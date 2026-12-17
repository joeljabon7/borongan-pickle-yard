-- ============================================================================
-- BORONGAN PICKLE YARD — Real SQLite Database Schema (14 Tables)
-- Compatible with Node.js built-in node:sqlite & DB Browser for SQLite
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. ROLES
CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. USERS (Administrator & Management Personnel Accounts)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id INTEGER NOT NULL REFERENCES roles(id) ON UPDATE CASCADE,
  full_name TEXT NOT NULL,
  mobile_number TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_verified INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  preferred_language TEXT NOT NULL DEFAULT 'en',
  fcm_token TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- 3. COURTS
CREATE TABLE IF NOT EXISTS courts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  court_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  environment TEXT NOT NULL,
  surface TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  hourly_rate REAL NOT NULL CHECK (hourly_rate >= 0),
  open_play_rate REAL NOT NULL DEFAULT 150.00 CHECK (open_play_rate >= 0),
  open_play_capacity INTEGER NOT NULL DEFAULT 16 CHECK (open_play_capacity BETWEEN 1 AND 16),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 4. COURT SCHEDULES (Configurable Time Availability)
CREATE TABLE IF NOT EXISTS court_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  court_id INTEGER NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  open_time TEXT NOT NULL DEFAULT '04:00',
  close_time TEXT NOT NULL DEFAULT '26:00',
  break_start TEXT DEFAULT '10:00',
  break_end TEXT DEFAULT '15:00',
  closed_hours TEXT NOT NULL DEFAULT '',
  slot_interval_minutes INTEGER NOT NULL DEFAULT 30,
  is_open INTEGER NOT NULL DEFAULT 1,
  UNIQUE (court_id, day_of_week)
);

CREATE INDEX IF NOT EXISTS idx_court_schedules_court ON court_schedules(court_id);

-- 5. PRICING RULES
CREATE TABLE IF NOT EXISTS pricing_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  court_id INTEGER REFERENCES courts(id) ON DELETE CASCADE,
  rule_name TEXT NOT NULL,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('weekday', 'weekend', 'holiday', 'special_event', 'peak')),
  specific_date TEXT,
  start_time TEXT,
  end_time TEXT,
  multiplier REAL NOT NULL DEFAULT 1.00,
  fixed_hourly_rate REAL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_pricing_rules_type_date ON pricing_rules(rule_type, specific_date);

-- 6. BLOCKED SCHEDULES
CREATE TABLE IF NOT EXISTS blocked_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  court_id INTEGER NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  block_date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  reason TEXT NOT NULL,
  block_type TEXT NOT NULL DEFAULT 'maintenance',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_blocked_schedules_lookup ON blocked_schedules(court_id, block_date);

-- 7. BOOKINGS
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_reference TEXT NOT NULL UNIQUE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_address TEXT NOT NULL,
  customer_contact TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  court_id INTEGER NOT NULL REFERENCES courts(id) ON DELETE RESTRICT,
  booking_type TEXT NOT NULL DEFAULT 'court_rental'
    CHECK (booking_type IN ('court_rental', 'open_play')),
  open_play_batch_id INTEGER REFERENCES open_play_batches(id) ON DELETE SET NULL,
  booking_date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  hours_count REAL NOT NULL DEFAULT 0,
  player_count INTEGER NOT NULL DEFAULT 1 CHECK (player_count >= 1),
  booking_status TEXT NOT NULL DEFAULT 'Pending'
    CHECK (booking_status IN ('Pending', 'Confirmed', 'Cancelled', 'Rejected', 'Completed')),
  total_amount REAL NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  notes TEXT NOT NULL DEFAULT '',
  qr_code_data TEXT NOT NULL DEFAULT '',
  cancelled_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (booking_type <> 'open_play' OR player_count <= 16)
);

CREATE INDEX IF NOT EXISTS idx_bookings_customer_email ON bookings(customer_email);
CREATE INDEX IF NOT EXISTS idx_bookings_customer_contact ON bookings(customer_contact);
CREATE INDEX IF NOT EXISTS idx_bookings_court_date ON bookings(court_id, booking_date);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(booking_status);

-- 8. BOOKING DETAILS
CREATE TABLE IF NOT EXISTS booking_details (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  court_id INTEGER NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  slot_date TEXT NOT NULL,
  slot_start TEXT NOT NULL,
  slot_end TEXT NOT NULL,
  slot_price REAL NOT NULL CHECK (slot_price >= 0),
  pricing_label TEXT NOT NULL DEFAULT 'Standard Rate',
  active_slot_key TEXT UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_booking_details_booking ON booking_details(booking_id);
CREATE INDEX IF NOT EXISTS idx_booking_details_court_date ON booking_details(court_id, slot_date);

-- 9. PAYMENTS
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  payer_name TEXT NOT NULL,
  payer_contact TEXT NOT NULL,
  payer_email TEXT NOT NULL,
  payment_method TEXT NOT NULL
    CHECK (payment_method IN ('GCash', 'Maya', 'Bank Transfer', 'Cash Payment', 'Pay at Venue')),
  payment_status TEXT NOT NULL DEFAULT 'Pending'
    CHECK (payment_status IN ('Pending', 'Awaiting Verification', 'Paid', 'Rejected', 'Refunded')),
  amount REAL NOT NULL DEFAULT 0 CHECK (amount >= 0),
  reference_number TEXT NOT NULL UNIQUE,
  gateway_provider TEXT NOT NULL DEFAULT 'manual_ph',
  gateway_transaction_id TEXT,
  receipt_number TEXT,
  verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verified_at TEXT,
  remarks TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(payment_status);
CREATE INDEX IF NOT EXISTS idx_payments_payer_email ON payments(payer_email);

-- 10. PAYMENT PROOFS
CREATE TABLE IF NOT EXISTS payment_proofs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  file_data TEXT,
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_payment_proofs_payment ON payment_proofs(payment_id);

-- 11. NOTIFICATIONS
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  recipient_email TEXT,
  recipient_contact TEXT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  notification_type TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'in_app',
  delivery_status TEXT NOT NULL DEFAULT 'sent',
  is_read INTEGER NOT NULL DEFAULT 0,
  related_booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_email ON notifications(recipient_email);

-- 12. ANNOUNCEMENTS
CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'promotion'
    CHECK (category IN ('promotion', 'holiday', 'tournament', 'advisory')),
  effective_date TEXT,
  is_published INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 13. AUDIT LOGS
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details TEXT NOT NULL,
  ip_address TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);

-- 14. WEB APP SETTINGS
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 15. OPEN PLAY BATCHES (Scheduled Open Play Hours & Batch Sessions)
CREATE TABLE IF NOT EXISTS open_play_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  court_id INTEGER NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  batch_name TEXT NOT NULL,
  day_of_week INTEGER CHECK (day_of_week BETWEEN 0 AND 6),
  specific_date TEXT,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  price_per_person REAL NOT NULL DEFAULT 100.00 CHECK (price_per_person >= 0),
  max_players INTEGER NOT NULL DEFAULT 16 CHECK (max_players BETWEEN 1 AND 16),
  skill_level TEXT NOT NULL DEFAULT 'All Levels',
  notes TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_open_play_batches_court ON open_play_batches(court_id, is_active);

