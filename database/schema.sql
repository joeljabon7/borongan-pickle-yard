-- ============================================================================
-- PICKLEBALL COURT BOOKING & MANAGEMENT SYSTEM (PHILIPPINES)
-- PostgreSQL Database Schema (13 Core Tables)
-- Supports: Fixed Time Start/End (Count Hours) & Open Play (Max 16 Players)
-- Schedule: Configurable Open/Close Time Availability + Midday Break + Late-Night
-- ============================================================================

-- 1. ROLES
CREATE TABLE IF NOT EXISTS roles (
  id SERIAL PRIMARY KEY,
  name VARCHAR(40) NOT NULL UNIQUE,
  description VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. USERS (Administrator & Management Personnel Accounts)
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  role_id INT NOT NULL REFERENCES roles(id) ON UPDATE CASCADE,
  full_name VARCHAR(120) NOT NULL,
  mobile_number VARCHAR(20) NOT NULL UNIQUE,
  email VARCHAR(160) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  is_verified BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  preferred_language VARCHAR(10) NOT NULL DEFAULT 'en',
  fcm_token TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- 3. COURTS
CREATE TABLE IF NOT EXISTS courts (
  id SERIAL PRIMARY KEY,
  court_code VARCHAR(20) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  environment VARCHAR(40) NOT NULL,
  surface VARCHAR(100) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  hourly_rate NUMERIC(10, 2) NOT NULL CHECK (hourly_rate >= 0),
  open_play_rate NUMERIC(10, 2) NOT NULL DEFAULT 150.00 CHECK (open_play_rate >= 0),
  open_play_capacity INT NOT NULL DEFAULT 16 CHECK (open_play_capacity BETWEEN 1 AND 16),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. COURT SCHEDULES (Configurable Time Availability: Open/Close/Break/Closed Hours)
CREATE TABLE IF NOT EXISTS court_schedules (
  id SERIAL PRIMARY KEY,
  court_id INT NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  day_of_week SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  open_time VARCHAR(5) NOT NULL DEFAULT '04:00',
  close_time VARCHAR(5) NOT NULL DEFAULT '26:00',
  break_start VARCHAR(5) DEFAULT '10:00',
  break_end VARCHAR(5) DEFAULT '15:00',
  closed_hours TEXT NOT NULL DEFAULT '',
  slot_interval_minutes SMALLINT NOT NULL DEFAULT 30,
  is_open BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (court_id, day_of_week)
);

CREATE INDEX IF NOT EXISTS idx_court_schedules_court ON court_schedules(court_id);

-- 5. PRICING RULES (Weekdays, Weekends, PH Holidays, Special Events, Peak Hours)
CREATE TABLE IF NOT EXISTS pricing_rules (
  id SERIAL PRIMARY KEY,
  court_id INT REFERENCES courts(id) ON DELETE CASCADE,
  rule_name VARCHAR(120) NOT NULL,
  rule_type VARCHAR(30) NOT NULL CHECK (rule_type IN ('weekday', 'weekend', 'holiday', 'special_event', 'peak')),
  specific_date DATE,
  start_time VARCHAR(5),
  end_time VARCHAR(5),
  multiplier NUMERIC(5, 2) NOT NULL DEFAULT 1.00,
  fixed_hourly_rate NUMERIC(10, 2),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pricing_rules_type_date ON pricing_rules(rule_type, specific_date);

-- 6. BLOCKED SCHEDULES (Maintenance, Tournaments, Private Events)
CREATE TABLE IF NOT EXISTS blocked_schedules (
  id SERIAL PRIMARY KEY,
  court_id INT NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  block_date DATE NOT NULL,
  start_time VARCHAR(5) NOT NULL,
  end_time VARCHAR(5) NOT NULL,
  reason VARCHAR(200) NOT NULL,
  block_type VARCHAR(40) NOT NULL DEFAULT 'maintenance',
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_blocked_schedules_lookup ON blocked_schedules(court_id, block_date);

-- 7. BOOKINGS (Supports court_rental & open_play up to 16 players + Guest Customer Info)
CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  booking_reference VARCHAR(30) NOT NULL UNIQUE,
  user_id INT REFERENCES users(id) ON DELETE SET NULL,
  customer_name VARCHAR(120) NOT NULL,
  customer_address VARCHAR(255) NOT NULL,
  customer_contact VARCHAR(30) NOT NULL,
  customer_email VARCHAR(160) NOT NULL,
  court_id INT NOT NULL REFERENCES courts(id) ON DELETE RESTRICT,
  booking_type VARCHAR(30) NOT NULL DEFAULT 'court_rental'
    CHECK (booking_type IN ('court_rental', 'open_play')),
  open_play_batch_id INT,
  booking_date DATE NOT NULL,
  start_time VARCHAR(5) NOT NULL,
  end_time VARCHAR(5) NOT NULL,
  duration_minutes INT NOT NULL CHECK (duration_minutes > 0),
  hours_count NUMERIC(5, 2) NOT NULL DEFAULT 0,
  player_count INT NOT NULL DEFAULT 1 CHECK (player_count >= 1),
  CHECK (booking_type <> 'open_play' OR player_count <= 16),
  booking_status VARCHAR(25) NOT NULL DEFAULT 'Pending'
    CHECK (booking_status IN ('Pending', 'Confirmed', 'Cancelled', 'Rejected', 'Completed')),
  total_amount NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  notes TEXT NOT NULL DEFAULT '',
  qr_code_data TEXT NOT NULL DEFAULT '',
  cancelled_reason VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bookings_customer_email ON bookings(customer_email);
CREATE INDEX IF NOT EXISTS idx_bookings_customer_contact ON bookings(customer_contact);
CREATE INDEX IF NOT EXISTS idx_bookings_court_date ON bookings(court_id, booking_date);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(booking_status);

-- 8. BOOKING DETAILS (Atomic slot locks preventing double booking)
CREATE TABLE IF NOT EXISTS booking_details (
  id SERIAL PRIMARY KEY,
  booking_id INT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  court_id INT NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  slot_date DATE NOT NULL,
  slot_start VARCHAR(5) NOT NULL,
  slot_end VARCHAR(5) NOT NULL,
  slot_price NUMERIC(10, 2) NOT NULL CHECK (slot_price >= 0),
  pricing_label VARCHAR(80) NOT NULL DEFAULT 'Standard Rate',
  active_slot_key VARCHAR(120) UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_booking_details_booking ON booking_details(booking_id);
CREATE INDEX IF NOT EXISTS idx_booking_details_court_date ON booking_details(court_id, slot_date);

-- 9. PAYMENTS
CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  booking_id INT NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
  user_id INT REFERENCES users(id) ON DELETE SET NULL,
  payer_name VARCHAR(120) NOT NULL,
  payer_contact VARCHAR(30) NOT NULL,
  payer_email VARCHAR(160) NOT NULL,
  payment_method VARCHAR(30) NOT NULL
    CHECK (payment_method IN ('GCash', 'Maya', 'Bank Transfer', 'Cash Payment', 'Pay at Venue')),
  payment_status VARCHAR(30) NOT NULL DEFAULT 'Pending'
    CHECK (payment_status IN ('Pending', 'Awaiting Verification', 'Paid', 'Rejected', 'Refunded')),
  amount NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  reference_number VARCHAR(50) NOT NULL UNIQUE,
  gateway_provider VARCHAR(50) NOT NULL DEFAULT 'manual_ph',
  gateway_transaction_id VARCHAR(100),
  receipt_number VARCHAR(50),
  verified_by INT REFERENCES users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ,
  remarks VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(payment_status);
CREATE INDEX IF NOT EXISTS idx_payments_payer_email ON payments(payer_email);

-- 10. PAYMENT PROOFS
CREATE TABLE IF NOT EXISTS payment_proofs (
  id SERIAL PRIMARY KEY,
  payment_id INT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  file_name VARCHAR(255) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  file_size INT NOT NULL,
  file_path VARCHAR(255) NOT NULL,
  file_data TEXT,
  uploaded_by INT REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_proofs_payment ON payment_proofs(payment_id);

-- 11. NOTIFICATIONS
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INT REFERENCES users(id) ON DELETE CASCADE,
  recipient_email VARCHAR(160),
  recipient_contact VARCHAR(30),
  title VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  notification_type VARCHAR(40) NOT NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'in_app',
  delivery_status VARCHAR(30) NOT NULL DEFAULT 'sent',
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  related_booking_id INT REFERENCES bookings(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_email ON notifications(recipient_email);

-- 12. ANNOUNCEMENTS
CREATE TABLE IF NOT EXISTS announcements (
  id SERIAL PRIMARY KEY,
  title VARCHAR(160) NOT NULL,
  body TEXT NOT NULL,
  category VARCHAR(30) NOT NULL DEFAULT 'promotion'
    CHECK (category IN ('promotion', 'holiday', 'tournament', 'advisory')),
  effective_date DATE,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. AUDIT LOGS
CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  user_id INT REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(80) NOT NULL,
  entity_type VARCHAR(50) NOT NULL,
  entity_id VARCHAR(60),
  details TEXT NOT NULL,
  ip_address VARCHAR(60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);

-- 14. WEB APP SETTINGS
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(80) PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. OPEN PLAY BATCHES (Scheduled Open Play Hours & Batch Sessions)
CREATE TABLE IF NOT EXISTS open_play_batches (
  id SERIAL PRIMARY KEY,
  court_id INT NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  batch_name VARCHAR(120) NOT NULL,
  day_of_week SMALLINT CHECK (day_of_week BETWEEN 0 AND 6),
  specific_date DATE,
  start_time VARCHAR(5) NOT NULL,
  end_time VARCHAR(5) NOT NULL,
  price_per_person NUMERIC(10, 2) NOT NULL DEFAULT 100.00 CHECK (price_per_person >= 0),
  max_players INT NOT NULL DEFAULT 16 CHECK (max_players BETWEEN 1 AND 16),
  skill_level VARCHAR(60) NOT NULL DEFAULT 'All Levels',
  notes TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_open_play_batches_court ON open_play_batches(court_id, is_active);
