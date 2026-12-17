const db = require("../db/pool");

async function logAudit({ userId = null, action, entityType, entityId = null, details, ipAddress = "127.0.0.1" }) {
  try {
    await db.query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, action, entityType, entityId ? String(entityId) : null, details, ipAddress]
    );
  } catch (err) {
    console.error("Audit log insert failed:", err.message);
  }
}

module.exports = { logAudit };

