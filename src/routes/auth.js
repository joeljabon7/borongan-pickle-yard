const express = require("express");
const bcrypt = require("bcryptjs");
const db = require("../db/pool");
const env = require("../config/env");
const { signAuthToken, authenticate, getClientIp } = require("../middleware/auth");
const { issueCsrfToken } = require("../middleware/csrf");
const { logAudit } = require("../services/audit");
const { isValidPHMobile, normalizePHMobile } = require("../utils/time");

const router = express.Router();

// In-memory brute-force protection for staff login (per IP + email)
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILS = 5;
const loginAttempts = new Map();

function getLoginBucket(key) {
  const now = Date.now();
  const rec = loginAttempts.get(key);
  if (!rec || now > rec.resetAt) {
    return { count: 0, resetAt: now + LOGIN_WINDOW_MS };
  }
  return rec;
}

function recordFailedLogin(key) {
  const bucket = getLoginBucket(key);
  bucket.count += 1;
  loginAttempts.set(key, bucket);
  if (loginAttempts.size > 1000) {
    const oldestKey = loginAttempts.keys().next().value;
    if (oldestKey) loginAttempts.delete(oldestKey);
  }
}

router.get("/csrf", (req, res) => {
  const csrfToken = issueCsrfToken(req, res);
  res.json({ csrfToken });
});

router.post("/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const clientIp = getClientIp(req);
    const attemptKey = `${clientIp}__${email || "unknown"}`;

    const bucket = getLoginBucket(attemptKey);
    if (bucket.count >= MAX_LOGIN_FAILS && Date.now() < bucket.resetAt) {
      const minsLeft = Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 60000));
      return res.status(429).json({
        error: `Too many failed login attempts. Try again in ${minsLeft} minute(s).`,
      });
    }

    if (!email || !password) {
      return res.status(400).json({ error: "Staff email and password are required." });
    }

    const result = await db.query(
      `SELECT u.*, r.name AS role_name
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.email = $1`,
      [email]
    );
    if (result.rows.length === 0) {
      recordFailedLogin(attemptKey);
      return res.status(401).json({ error: "Invalid staff email or password." });
    }

    const user = result.rows[0];
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      recordFailedLogin(attemptKey);
      await logAudit({
        userId: user.id,
        action: "STAFF_LOGIN_FAILED",
        entityType: "users",
        entityId: user.id,
        details: `Failed login attempt for ${email}`,
        ipAddress: clientIp,
      });
      return res.status(401).json({ error: "Invalid staff email or password." });
    }
    if (!user.is_active) {
      return res.status(403).json({ error: "Staff account is deactivated." });
    }

    loginAttempts.delete(attemptKey);

    const token = signAuthToken(user);
    res.cookie("ejj_token", token, {
      httpOnly: true,
      sameSite: "lax",
      secure: env.nodeEnv === "production",
      maxAge: 12 * 3600 * 1000,
      path: "/",
    });

    await logAudit({
      userId: user.id,
      action: "STAFF_LOGIN",
      entityType: "users",
      entityId: user.id,
      details: `Staff logged in (${user.role_name})`,
      ipAddress: getClientIp(req),
    });

    res.json({
      token,
      user: {
        id: user.id,
        full_name: user.full_name,
        mobile_number: user.mobile_number,
        email: user.email,
        role: user.role_name,
        preferred_language: user.preferred_language,
      },
    });
  } catch (err) {
    console.error("Staff login error:", err);
    res.status(500).json({ error: "Login failed." });
  }
});

router.post("/logout", (_req, res) => {
  res.clearCookie("ejj_token", { path: "/" });
  res.json({ message: "Logged out." });
});

router.get("/me", authenticate, (req, res) => {
  res.json({ user: req.user });
});

router.put("/profile", authenticate, async (req, res) => {
  try {
    const fullName = String(req.body.fullName || req.user.full_name).trim();
    const newEmail = String(req.body.email || req.user.email).trim().toLowerCase();
    const mobile = normalizePHMobile(req.body.mobileNumber || req.user.mobile_number);
    const preferredLanguage = req.body.preferredLanguage === "fil" ? "fil" : "en";
    const currentPassword = req.body.currentPassword ? String(req.body.currentPassword) : "";
    const newPassword = req.body.newPassword ? String(req.body.newPassword) : "";

    if (fullName.length < 2) {
      return res.status(400).json({ error: "Full name must be at least 2 characters." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      return res.status(400).json({ error: "Please enter a valid staff email address." });
    }
    if (!isValidPHMobile(mobile)) {
      return res.status(400).json({ error: "Mobile number must follow Philippine format +639XXXXXXXXX." });
    }

    const emailChanged = newEmail !== String(req.user.email || "").toLowerCase();
    if (emailChanged) {
      const dupRes = await db.query(
        "SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2 LIMIT 1",
        [newEmail, req.user.id]
      );
      if (dupRes.rows.length > 0) {
        return res.status(409).json({ error: "That email address is already used by another staff account." });
      }
    }

    if (newPassword || emailChanged) {
      if (!currentPassword) {
        return res.status(400).json({ error: "Current password is required to change your login email or password." });
      }
      const userPassRes = await db.query("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
      const hash = userPassRes.rows[0]?.password_hash || "";
      const matches = await bcrypt.compare(currentPassword, hash);
      if (!matches) {
        return res.status(401).json({ error: "Current password is incorrect." });
      }
    }

    if (newPassword) {
      if (newPassword.length < 8) {
        return res.status(400).json({ error: "New password must be at least 8 characters." });
      }
      const newHash = await bcrypt.hash(newPassword, 10);
      await db.query(
        `UPDATE users SET full_name = $1, email = $2, mobile_number = $3, preferred_language = $4, password_hash = $5, updated_at = NOW()
         WHERE id = $6`,
        [fullName, newEmail, mobile, preferredLanguage, newHash, req.user.id]
      );
    } else {
      await db.query(
        `UPDATE users SET full_name = $1, email = $2, mobile_number = $3, preferred_language = $4, updated_at = NOW()
         WHERE id = $5`,
        [fullName, newEmail, mobile, preferredLanguage, req.user.id]
      );
    }

    const updated = await db.query(
      `SELECT u.id, u.full_name, u.mobile_number, u.email, u.preferred_language, r.name AS role
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`,
      [req.user.id]
    );
    const updatedUser = updated.rows[0];

    if (emailChanged || newPassword) {
      const refreshedToken = signAuthToken({
        id: updatedUser.id,
        email: updatedUser.email,
        role_name: updatedUser.role,
      });
      res.cookie("ejj_token", refreshedToken, {
        httpOnly: true,
        sameSite: "lax",
        secure: env.nodeEnv === "production",
        maxAge: 12 * 3600 * 1000,
        path: "/",
      });
      await logAudit({
        userId: req.user.id,
        action: newPassword ? "STAFF_ACCOUNT_SECURITY_UPDATED" : "STAFF_EMAIL_CHANGED",
        entityType: "users",
        entityId: req.user.id,
        details: `Updated account (${updatedUser.email}${newPassword ? ", password changed" : ""})`,
        ipAddress: getClientIp(req),
      });
    }

    res.json({ message: "Staff account settings updated.", user: updatedUser });
  } catch (err) {
    console.error("Profile update error:", err);
    res.status(500).json({ error: "Failed to update profile." });
  }
});

router.post("/fcm-token", authenticate, async (req, res) => {
  try {
    const fcmToken = String(req.body.fcmToken || "").trim();
    if (!fcmToken) return res.status(400).json({ error: "FCM token is required." });
    await db.query("UPDATE users SET fcm_token = $1, updated_at = NOW() WHERE id = $2", [
      fcmToken,
      req.user.id,
    ]);
    res.json({ message: "Push notification token registered." });
  } catch {
    res.status(500).json({ error: "Failed to save FCM token." });
  }
});

module.exports = router;
