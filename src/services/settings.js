const db = require("../db/pool");
const env = require("../config/env");

const DEFAULT_SETTINGS = {
  app_name: env.appName || "BORONGAN PICKLE YARD",
  brand_subtitle: "Borongan • Philippines",
  hero_title: "Book Pickleball Courts — Fixed Time or Open Play (Max 16)",
  hero_subtitle:
    "Check live Open/Close time availability, select Time Start & Time End to count hours & compute amount (₱), or join Open Play.",
  club_phone: "+63 917 100 0001",
  club_email: "admin@ejjpickleball.ph",
  club_address: "Borongan City, Eastern Samar",
  cancellation_cutoff_hours: "4",
  advance_booking_days: "30",
  default_language: "en",
  open_play_max_players: "16",
  gcash_account_name: "BORONGAN PICKLE YARD",
  gcash_number: "+63 917 100 0001",
  maya_account_name: "BORONGAN PICKLE YARD",
  maya_number: "+63 917 100 0002",
  bank_account_details: "BDO Savings: 0045-8012-9931 (InstaPay / PESONet)",
  enabled_payment_methods: "GCash,Maya,Bank Transfer,Cash Payment,Pay at Venue",
  gcash_qr_image: "",
  maya_qr_image: "",
  bank_qr_image: "",
};

const QR_SETTING_KEYS = {
  gcash: "gcash_qr_image",
  maya: "maya_qr_image",
  bank: "bank_qr_image",
};

async function ensureDefaultSettings() {
  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    await db.query(
      `INSERT INTO app_settings (setting_key, setting_value)
       VALUES ($1, $2)
       ON CONFLICT (setting_key) DO NOTHING`,
      [key, String(val)]
    );
  }
}

async function getSettings() {
  const res = await db.query("SELECT setting_key, setting_value FROM app_settings");
  const merged = { ...DEFAULT_SETTINGS };
  for (const row of res.rows) {
    if (String(row.setting_key || "").startsWith("qr_blob_")) continue;
    merged[row.setting_key] = row.setting_value;
  }
  return {
    ...merged,
    cancellation_cutoff_hours: Number(merged.cancellation_cutoff_hours || 4),
    advance_booking_days: Number(merged.advance_booking_days || 30),
    open_play_max_players: Math.min(16, Math.max(1, Number(merged.open_play_max_players || 16))),
    enabled_payment_methods_list: String(merged.enabled_payment_methods || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

async function updateSettings(updates) {
  const allowedKeys = Object.keys(DEFAULT_SETTINGS);
  for (const key of allowedKeys) {
    if (updates[key] === undefined) continue;
    let val = updates[key];
    if (Array.isArray(val)) val = val.join(",");
    val = String(val).trim();

    if (key === "cancellation_cutoff_hours") {
      val = String(Math.max(0, Math.min(72, Number(val) || 0)));
    } else if (key === "advance_booking_days") {
      val = String(Math.max(1, Math.min(365, Number(val) || 30)));
    } else if (key === "open_play_max_players") {
      val = String(Math.max(1, Math.min(16, Number(val) || 16)));
    } else if (key === "default_language") {
      val = val === "fil" ? "fil" : "en";
    } else if (key === "gcash_qr_image" || key === "maya_qr_image" || key === "bank_qr_image") {
      if (val && !/^\/api\/settings\/payment-qr\/[a-zA-Z0-9._-]+$/.test(val)) {
        continue;
      }
    }

    await db.query(
      `INSERT INTO app_settings (setting_key, setting_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (setting_key) DO UPDATE SET setting_value = $2, updated_at = NOW()`,
      [key, val]
    );
  }
  return getSettings();
}

async function saveQrBlob(fileName, mimeType, base64Data) {
  const safeName = String(fileName || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeName || !base64Data) return;
  const payload = `data:${mimeType || "image/png"};base64,${base64Data}`;
  await db.query(
    `INSERT INTO app_settings (setting_key, setting_value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = $2, updated_at = NOW()`,
    [`qr_blob_${safeName}`, payload]
  );
}

async function getQrBlobByFileName(fileName) {
  const safeName = String(fileName || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeName) return null;
  const res = await db.query("SELECT setting_value FROM app_settings WHERE setting_key = $1 LIMIT 1", [
    `qr_blob_${safeName}`,
  ]);
  const raw = res.rows[0]?.setting_value || "";
  const match = /^data:([^;]+);base64,(.+)$/.exec(raw);
  if (!match) return null;
  return {
    mimeType: match[1],
    buffer: Buffer.from(match[2], "base64"),
  };
}

async function deleteQrBlob(fileName) {
  const safeName = String(fileName || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeName) return;
  await db.query("DELETE FROM app_settings WHERE setting_key = $1", [`qr_blob_${safeName}`]);
}

module.exports = {
  DEFAULT_SETTINGS,
  QR_SETTING_KEYS,
  ensureDefaultSettings,
  getSettings,
  updateSettings,
  saveQrBlob,
  getQrBlobByFileName,
  deleteQrBlob,
};

