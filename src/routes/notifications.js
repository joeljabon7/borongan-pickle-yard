const express = require("express");
const db = require("../db/pool");
const { optionalAuth } = require("../middleware/auth");

const router = express.Router();

router.get("/announcements", async (_req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM announcements WHERE is_published = TRUE ORDER BY created_at DESC LIMIT 20"
    );
    res.json({ announcements: result.rows });
  } catch (err) {
    console.error("Announcements error:", err);
    res.status(500).json({ error: "Failed to load announcements." });
  }
});

router.get("/lookup", optionalAuth, async (req, res) => {
  try {
    const email = String(req.query.email || "").trim().toLowerCase();
    let result;
    if (req.user) {
      result = await db.query(
        `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [req.user.id]
      );
    } else if (email) {
      result = await db.query(
        `SELECT * FROM notifications WHERE recipient_email = $1 ORDER BY created_at DESC LIMIT 50`,
        [email]
      );
    } else {
      return res.json({ notifications: [], unreadCount: 0 });
    }

    const unreadCount = result.rows.filter((n) => !n.is_read).length;
    res.json({ notifications: result.rows, unreadCount });
  } catch (err) {
    console.error("Get notifications error:", err);
    res.status(500).json({ error: "Failed to load notifications." });
  }
});

router.put("/:id/read", optionalAuth, async (req, res) => {
  try {
    await db.query("UPDATE notifications SET is_read = TRUE WHERE id = $1", [
      Number(req.params.id),
    ]);
    res.json({ message: "Notification marked as read." });
  } catch {
    res.status(500).json({ error: "Failed to mark notification read." });
  }
});

module.exports = router;
