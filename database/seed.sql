-- ============================================================================
-- PICKLEBALL COURT BOOKING & MANAGEMENT SYSTEM (PHILIPPINES)
-- Sample Seed Data for PostgreSQL
-- Courts: Court 1 Indoor & Court 2 Outdoor (Open Play max 16 players)
-- Default Availability: Open 4:00 AM–10:00 AM | Closed 10:00 AM–3:00 PM | Open 3:00 PM–2:00 AM
-- ============================================================================

INSERT INTO roles (name, description) VALUES
  ('admin', 'Full facility, booking, payment, staff, pricing, and system administration'),
  ('manager', 'Operations & management personnel for bookings, payments, courts, and reports')
ON CONFLICT (name) DO NOTHING;

INSERT INTO users (role_id, full_name, mobile_number, email, password_hash, is_verified, is_active, preferred_language)
SELECT r.id, 'Club Administrator', '+639171000001', 'admin@ejjpickleball.ph',
  '$2a$10$OiTpZyR9GrvJgf65K8fUzuhOHl7F5hiRQcRRgi0HHaiLFqzkUEA06', TRUE, TRUE, 'en'
FROM roles r WHERE r.name = 'admin'
ON CONFLICT (email) DO NOTHING;

INSERT INTO users (role_id, full_name, mobile_number, email, password_hash, is_verified, is_active, preferred_language)
SELECT r.id, 'Court Operations Manager', '+639171000002', 'manager@ejjpickleball.ph',
  '$2a$10$dBafUw0YGVu9KavUr69MMurvhJn1rcjTEfW.tLT6GxOKGYkkRBu96', TRUE, TRUE, 'en'
FROM roles r WHERE r.name = 'manager'
ON CONFLICT (email) DO NOTHING;

INSERT INTO courts (court_code, name, environment, surface, description, hourly_rate, open_play_rate, open_play_capacity, is_active) VALUES
  ('C1', 'Court 1 Indoor', 'Indoor', 'Pro Cushion Acrylic', 'Climate-controlled indoor pickleball court. Open 4:00 AM–10:00 AM & 3:00 PM–2:00 AM.', 500.00, 150.00, 16, TRUE),
  ('C2', 'Court 2 Outdoor', 'Outdoor', 'USAPA Tournament Acrylic', 'Outdoor floodlit court with windscreens. Open 4:00 AM–10:00 AM & 3:00 PM–2:00 AM.', 300.00, 100.00, 16, TRUE)
ON CONFLICT (court_code) DO NOTHING;

INSERT INTO court_schedules (court_id, day_of_week, open_time, close_time, break_start, break_end, closed_hours, slot_interval_minutes, is_open)
SELECT c.id, d.dow, '04:00', '26:00', '10:00', '15:00', '', 30, TRUE
FROM courts c
CROSS JOIN (VALUES (0),(1),(2),(3),(4),(5),(6)) AS d(dow)
ON CONFLICT (court_id, day_of_week) DO NOTHING;

INSERT INTO pricing_rules (court_id, rule_name, rule_type, specific_date, start_time, end_time, multiplier, is_active) VALUES
  (NULL, 'Evening Peak Hours (5PM–9PM)', 'peak', NULL, '17:00', '21:00', 1.20, TRUE),
  (NULL, 'Weekend Rate (Sat & Sun)', 'weekend', NULL, NULL, NULL, 1.15, TRUE),
  (NULL, 'Rizal Day Holiday Rate', 'holiday', '2026-12-30', NULL, NULL, 1.25, TRUE),
  (NULL, 'Christmas Day Holiday Rate', 'holiday', '2026-12-25', NULL, NULL, 1.25, TRUE);

INSERT INTO announcements (title, body, category, effective_date, is_published) VALUES
  ('BORONGAN PICKLE YARD Operating Hours', 'Court 1 Indoor & Court 2 Outdoor are Open 4:00 AM–10:00 AM and 3:00 PM–2:00 AM (Closed 10:00 AM–3:00 PM). Book Fixed Time Court Rental or Open Play (up to 16 players)!', 'advisory', CURRENT_DATE, TRUE);
