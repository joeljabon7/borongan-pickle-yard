const jwt = require("jsonwebtoken");
const db = require("../db/pool");
const env = require("../config/env");

function signAuthToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role_name,
    },
    env.jwtSecret,
    { expiresIn: "12h" }
  );
}

async function resolveUserFromRequest(req) {
  let token = null;
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    token = authHeader.slice(7).trim();
  } else if (req.cookies && req.cookies.ejj_token) {
    token = req.cookies.ejj_token;
  }
  if (!token) return null;

  const payload = jwt.verify(token, env.jwtSecret);
  const result = await db.query(
    `SELECT u.id, u.full_name, u.mobile_number, u.email, u.is_verified, u.is_active,
            u.preferred_language, u.fcm_token, r.name AS role
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [payload.sub]
  );
  if (result.rows.length === 0 || !result.rows[0].is_active) return null;
  return result.rows[0];
}

async function authenticate(req, res, next) {
  try {
    const user = await resolveUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: "Staff authentication required." });
    }
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired session token." });
  }
}

async function optionalAuth(req, _res, next) {
  try {
    req.user = await resolveUserFromRequest(req);
  } catch {
    req.user = null;
  }
  next();
}

function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: "Staff authentication required." });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: "Insufficient permissions for this action." });
    }
    next();
  };
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return req.socket?.remoteAddress || "127.0.0.1";
}

module.exports = {
  signAuthToken,
  authenticate,
  optionalAuth,
  requireRoles,
  getClientIp,
};
