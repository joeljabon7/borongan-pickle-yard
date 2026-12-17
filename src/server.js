const path = require("path");
const express = require("express");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const env = require("./config/env");
const db = require("./db/pool");
const { ensureSchemaAndSeed } = require("./db/init");
const { verifyCsrf } = require("./middleware/csrf");

const authRoutes = require("./routes/auth");
const courtsRoutes = require("./routes/courts");
const bookingsRoutes = require("./routes/bookings");
const paymentsRoutes = require("./routes/payments");
const notificationsRoutes = require("./routes/notifications");
const adminRoutes = require("./routes/admin");
const settingsRoutes = require("./routes/settings");

function createApp() {
  const app = express();
  app.set("trust proxy", 1);

  app.use(
    helmet({
      contentSecurityPolicy: false, // Allow Bootstrap 5 CDN + Google Fonts + inline QR data URLs
    })
  );
  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  // Static frontend assets
  app.use(express.static(path.join(__dirname, "../public")));

  // Health endpoint
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      app: env.appName,
      timezone: env.timezone,
      currency: "PHP",
      dbMode: db.getDbMode(),
    });
  });

  // CSRF protection on all state-changing /api routes
  app.use("/api", verifyCsrf);

  // REST API routes
  app.use("/api/auth", authRoutes);
  app.use("/api/courts", courtsRoutes);
  app.use("/api/bookings", bookingsRoutes);
  app.use("/api/payments", paymentsRoutes);
  app.use("/api/notifications", notificationsRoutes);
  app.use("/api/admin", adminRoutes);
  app.use("/api/settings", settingsRoutes);

  // SPA fallback
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api/")) {
      return res.status(404).json({ error: "API endpoint not found." });
    }
    res.sendFile(path.join(__dirname, "../public/index.html"));
  });

  return app;
}

if (require.main === module) {
  ensureSchemaAndSeed()
    .then((mode) => {
      const app = createApp();
      app.listen(env.port, () => {
        console.log(`${env.appName} running at http://127.0.0.1:${env.port} [DB: ${mode}]`);
      });
    })
    .catch((err) => {
      console.error("Failed to start server:", err);
      process.exit(1);
    });
}

module.exports = { createApp };

