const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");
const QRCode = require("qrcode");
const db = require("./pool");
const { ensureDefaultSettings } = require("../services/settings");
const { getManilaNow, addDaysISO } = require("../utils/time");

async function ensureOpenPlayBatchMigrations(mode) {
  if (mode === "postgres") {
    await db.query(
      `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS open_play_batch_id INT REFERENCES open_play_batches(id) ON DELETE SET NULL`
    );
    await db.query(`ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS file_data TEXT`);
  } else {
    const colsRes = await db.query("PRAGMA table_info(bookings)");
    const hasBatchCol = colsRes.rows.some((c) => c.name === "open_play_batch_id");
    if (!hasBatchCol) {
      await db.query(
        "ALTER TABLE bookings ADD COLUMN open_play_batch_id INTEGER REFERENCES open_play_batches(id) ON DELETE SET NULL"
      );
    }
    const proofColsRes = await db.query("PRAGMA table_info(payment_proofs)");
    const hasFileDataCol = proofColsRes.rows.some((c) => c.name === "file_data");
    if (!hasFileDataCol) {
      await db.query("ALTER TABLE payment_proofs ADD COLUMN file_data TEXT");
    }
  }

  const seededRes = await db.query(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'open_play_batches_seeded'"
  );
  if (seededRes.rows.length === 0) {
    const existingBatches = await db.query("SELECT COUNT(*) AS cnt FROM open_play_batches");
    if (Number(existingBatches.rows[0]?.cnt || 0) === 0) {
      const c2Res = await db.query("SELECT id FROM courts WHERE court_code = 'C2' LIMIT 1");
      const fallbackCourtRes = c2Res.rows.length > 0 ? c2Res : await db.query("SELECT id FROM courts ORDER BY id ASC LIMIT 1");
      if (fallbackCourtRes.rows.length > 0) {
        const targetCourtId = fallbackCourtRes.rows[0].id;
        const b1 = await db.query(
          `INSERT INTO open_play_batches (court_id, batch_name, day_of_week, specific_date, start_time, end_time, price_per_person, max_players, skill_level, notes, is_active)
           VALUES ($1, 'Batch 1 Open Play', NULL, NULL, '17:00', '21:00', 100.00, 16, 'All Levels', 'Evening Open Play Session (5:00 PM - 9:00 PM)', TRUE)
           RETURNING id`,
          [targetCourtId]
        );
        await db.query(
          `INSERT INTO open_play_batches (court_id, batch_name, day_of_week, specific_date, start_time, end_time, price_per_person, max_players, skill_level, notes, is_active)
           VALUES ($1, 'Batch 2 Open Play', NULL, NULL, '21:00', '25:00', 100.00, 16, 'All Levels', 'Late Night Open Play Session (9:00 PM - 1:00 AM)', TRUE)`,
          [targetCourtId]
        );
        if (b1.rows[0]?.id) {
          await db.query(
            `UPDATE bookings SET open_play_batch_id = $1
             WHERE court_id = $2 AND booking_type = 'open_play' AND open_play_batch_id IS NULL
               AND start_time >= '17:00' AND end_time <= '21:00'`,
            [b1.rows[0].id, targetCourtId]
          );
        }
      }
    }
    await db.query(
      `INSERT INTO app_settings (setting_key, setting_value)
       VALUES ('open_play_batches_seeded', '1')
       ON CONFLICT (setting_key) DO NOTHING`
    );
  }
}

async function ensureSchemaAndSeed() {
  const mode = await db.initPool();

  if (mode === "postgres") {
    const schemaPath = path.join(__dirname, "../../database/schema.sql");
    const schemaSql = fs.readFileSync(schemaPath, "utf8");
    await db.query(schemaSql);
  }

  const existingRoles = await db.query("SELECT COUNT(*) AS cnt FROM roles");
  if (Number(existingRoles.rows[0].cnt) > 0) {
    await ensureDefaultSettings();
    await ensureOpenPlayBatchMigrations(mode);
    return mode;
  }

  // 1. Seed Staff Roles
  const roleDefs = [
    ["admin", "Full facility, booking, payment, staff, pricing, and system administration"],
    ["manager", "Operations & management personnel for bookings, payments, courts, and reports"],
  ];
  const roleIds = {};
  for (const [name, desc] of roleDefs) {
    const r = await db.query(
      "INSERT INTO roles (name, description) VALUES ($1, $2) RETURNING id",
      [name, desc]
    );
    roleIds[name] = r.rows[0].id;
  }

  // 2. Seed Staff Accounts
  const adminHash = bcrypt.hashSync("Admin@1234", 10);
  const managerHash = bcrypt.hashSync("Manager@1234", 10);

  const adminRes = await db.query(
    `INSERT INTO users (role_id, full_name, mobile_number, email, password_hash, is_verified, is_active, preferred_language)
     VALUES ($1, $2, $3, $4, $5, TRUE, TRUE, 'en') RETURNING id`,
    [roleIds.admin, "Club Administrator", "+639171000001", "admin@ejjpickleball.ph", adminHash]
  );
  const adminId = adminRes.rows[0].id;

  await db.query(
    `INSERT INTO users (role_id, full_name, mobile_number, email, password_hash, is_verified, is_active, preferred_language)
     VALUES ($1, $2, $3, $4, $5, TRUE, TRUE, 'en')`,
    [roleIds.manager, "Court Operations Manager", "+639171000002", "manager@ejjpickleball.ph", managerHash]
  );

  // 3. Seed Facility Courts: Court 1 Indoor & Court 2 Outdoor (Open Play limit = 16 players)
  const courtRows = [
    [
      "C1",
      "Court 1 Indoor",
      "Indoor",
      "Pro Cushion Acrylic",
      "Climate-controlled indoor court. Open 4:00 AM–10:00 AM & 3:00 PM–2:00 AM.",
      500.0,
      150.0,
      16,
    ],
    [
      "C2",
      "Court 2 Outdoor",
      "Outdoor",
      "USAPA Tournament Acrylic",
      "Outdoor floodlit court with windscreens. Open 4:00 AM–10:00 AM & 3:00 PM–2:00 AM.",
      300.0,
      100.0,
      16,
    ],
  ];
  const courtIds = {};
  for (const [code, name, envName, surface, desc, rate, opRate, opCap] of courtRows) {
    const cRes = await db.query(
      `INSERT INTO courts (court_code, name, environment, surface, description, hourly_rate, open_play_rate, open_play_capacity, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE) RETURNING id`,
      [code, name, envName, surface, desc, rate, opRate, opCap]
    );
    const cid = cRes.rows[0].id;
    courtIds[code] = cid;

    for (let dow = 0; dow <= 6; dow += 1) {
      await db.query(
        `INSERT INTO court_schedules (court_id, day_of_week, open_time, close_time, break_start, break_end, closed_hours, slot_interval_minutes, is_open)
         VALUES ($1, $2, '04:00', '26:00', '10:00', '15:00', '', 30, TRUE)`,
        [cid, dow]
      );
    }
  }

  // 4. Pricing Rules
  const { dateISO: todayISO } = getManilaNow();
  const tomorrowISO = addDaysISO(todayISO, 1);

  const pricingDefs = [
    [null, "Evening Peak Hours (5PM–9PM)", "peak", null, "17:00", "21:00", 1.2],
    [null, "Weekend Rate (Sat & Sun)", "weekend", null, null, null, 1.15],
    [null, "Rizal Day Holiday Rate", "holiday", "2026-12-30", null, null, 1.25],
    [null, "Christmas Day Holiday Rate", "holiday", "2026-12-25", null, null, 1.25],
  ];
  for (const [cid, name, type, specDate, st, et, mult] of pricingDefs) {
    await db.query(
      `INSERT INTO pricing_rules (court_id, rule_name, rule_type, specific_date, start_time, end_time, multiplier, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)`,
      [cid, name, type, specDate, st, et, mult]
    );
  }

  // 5. Sample Blocked Schedule (Maintenance on C2 tomorrow 06:00-07:00)
  await db.query(
    `INSERT INTO blocked_schedules (court_id, block_date, start_time, end_time, reason, block_type, created_by)
     VALUES ($1, $2, '06:00', '07:00', 'Morning Court Wash & Net Check', 'maintenance', $3)`,
    [courtIds.C2, tomorrowISO, adminId]
  );

  // 6. Sample Guest Bookings
  const qr1 = await QRCode.toDataURL(`PKL-2026-1001|C1|${todayISO}|18:00-20:00|Juan Dela Cruz`);
  const b1Res = await db.query(
    `INSERT INTO bookings (booking_reference, user_id, customer_name, customer_address, customer_contact, customer_email, court_id, booking_type, booking_date, start_time, end_time, duration_minutes, hours_count, player_count, booking_status, total_amount, notes, qr_code_data)
     VALUES ('PKL-2026-1001', NULL, 'Juan Dela Cruz', 'Brgy. Songco, Borongan City, Eastern Samar', '+639175551234', 'juan@example.ph', $1, 'court_rental', $2, '18:00', '20:00', 120, 2.00, 4, 'Confirmed', 1200.00, 'Doubles evening match (2 hrs)', $3)
     RETURNING id`,
    [courtIds.C1, todayISO, qr1]
  );
  const b1Id = b1Res.rows[0].id;
  for (const [st, en] of [["18:00", "18:30"], ["18:30", "19:00"], ["19:00", "19:30"], ["19:30", "20:00"]]) {
    await db.query(
      `INSERT INTO booking_details (booking_id, court_id, slot_date, slot_start, slot_end, slot_price, pricing_label, active_slot_key)
       VALUES ($1, $2, $3, $4, $5, 300.00, 'Evening Peak Hours (5PM–9PM)', $6)`,
      [b1Id, courtIds.C1, todayISO, st, en, `${courtIds.C1}__${todayISO}__${st}`]
    );
  }
  await db.query(
    `INSERT INTO payments (booking_id, user_id, payer_name, payer_contact, payer_email, payment_method, payment_status, amount, reference_number, receipt_number, verified_by, verified_at, remarks)
     VALUES ($1, NULL, 'Juan Dela Cruz', '+639175551234', 'juan@example.ph', 'GCash', 'Paid', 1200.00, 'PH-PAY-100101', 'OR-2026-0001', $2, NOW(), 'GCash transfer verified')`,
    [b1Id, adminId]
  );

  // (b) Open Play Per-Player Rental: Court 2 Outdoor 5:00 PM - 7:00 PM (12 players x ₱100/player/hr x 1.2 peak x 2 hrs = ₱2,880.00, 4 spots left of 16)
  const qr2 = await QRCode.toDataURL(`PKL-2026-1002|C2|${todayISO}|17:00-19:00|Maria Clara Santos`);
  const b2Res = await db.query(
    `INSERT INTO bookings (booking_reference, user_id, customer_name, customer_address, customer_contact, customer_email, court_id, booking_type, booking_date, start_time, end_time, duration_minutes, hours_count, player_count, booking_status, total_amount, notes, qr_code_data)
     VALUES ('PKL-2026-1002', NULL, 'Maria Clara Santos', 'Brgy. Campesao, Borongan City, Eastern Samar', '+639285554321', 'maria@example.ph', $1, 'open_play', $2, '17:00', '19:00', 120, 2.00, 12, 'Pending', 2880.00, 'Open Play group (12/16 players, 2 hrs)', $3)
     RETURNING id`,
    [courtIds.C2, todayISO, qr2]
  );
  const b2Id = b2Res.rows[0].id;
  for (const [st, en] of [["17:00", "17:30"], ["17:30", "18:00"], ["18:00", "18:30"], ["18:30", "19:00"]]) {
    await db.query(
      `INSERT INTO booking_details (booking_id, court_id, slot_date, slot_start, slot_end, slot_price, pricing_label, active_slot_key)
       VALUES ($1, $2, $3, $4, $5, 720.00, 'Open Play (12 players) • Evening Peak Hours', $6)`,
      [b2Id, courtIds.C2, todayISO, st, en, `${courtIds.C2}__${todayISO}__${st}__PKL-2026-1002`]
    );
  }
  await db.query(
    `INSERT INTO payments (booking_id, user_id, payer_name, payer_contact, payer_email, payment_method, payment_status, amount, reference_number, remarks)
     VALUES ($1, NULL, 'Maria Clara Santos', '+639285554321', 'maria@example.ph', 'Maya', 'Awaiting Verification', 2880.00, 'PH-PAY-100102', 'Open Play per-player payment submitted')`,
    [b2Id]
  );

  // 7. Announcements & Audit Logs
  await db.query(
    `INSERT INTO announcements (title, body, category, effective_date, is_published, created_by)
     VALUES ('BORONGAN PICKLE YARD Operating Schedule', 'Court 1 Indoor & Court 2 Outdoor are Open 4:00 AM–10:00 AM and 3:00 PM–2:00 AM (Closed 10:00 AM–3:00 PM). Court Rental & Open Play (up to 16 players) available!', 'advisory', $1, TRUE, $2)`,
    [todayISO, adminId]
  );

  await db.query(
    `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, ip_address)
     VALUES ($1, 'SYSTEM_SEED', 'system', 'init', 'Initialized Court 1 Indoor & Court 2 Outdoor (Open Play max 16, split schedule)', '127.0.0.1')`,
    [adminId]
  );

  await ensureDefaultSettings();
  await ensureOpenPlayBatchMigrations(mode);

  return mode;
}

if (require.main === module) {
  ensureSchemaAndSeed()
    .then((mode) => {
      console.log(`Database initialized successfully in mode: ${mode}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error("Database initialization failed:", err);
      process.exit(1);
    });
}

module.exports = { ensureSchemaAndSeed };
