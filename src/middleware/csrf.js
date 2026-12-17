const crypto = require("crypto");
const env = require("../config/env");

const CSRF_COOKIE = "ejj_csrf";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function generateCsrfToken() {
  return crypto.randomBytes(24).toString("hex");
}

function issueCsrfToken(req, res) {
  const token = generateCsrfToken();
  res.cookie(CSRF_COOKIE, token, {
    httpOnly: false, // Readable by SPA to send in X-CSRF-Token header (double-submit pattern)
    sameSite: "lax",
    secure: env.nodeEnv === "production",
    path: "/",
  });
  return token;
}

function verifyCsrf(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next();

  const cookieToken = req.cookies?.[CSRF_COOKIE];
  const headerToken = req.headers["x-csrf-token"];

  if (!cookieToken || !headerToken || cookieToken.length !== String(headerToken).length) {
    return res.status(403).json({ error: "Invalid or missing CSRF token." });
  }

  const a = Buffer.from(cookieToken);
  const b = Buffer.from(String(headerToken));
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ error: "CSRF token mismatch." });
  }

  next();
}

module.exports = {
  CSRF_COOKIE,
  issueCsrfToken,
  verifyCsrf,
};

