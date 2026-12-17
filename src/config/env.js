const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

module.exports = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || "development",
  appName: process.env.APP_NAME || "BORONGAN PICKLE YARD",
  timezone: process.env.TIMEZONE || "Asia/Manila",
  dbMode: process.env.DB_MODE || "auto",
  sqlitePath: process.env.SQLITE_PATH || path.join(__dirname, "../../database/pickleball.db"),
  databaseUrl: process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/pickleball_ph",
  jwtSecret: process.env.JWT_SECRET || "dev-ejj-pickleball-ph-jwt-secret-change-me",
  csrfSecret: process.env.CSRF_SECRET || "dev-ejj-pickleball-ph-csrf-secret-change-me",
  paymentProvider: process.env.PAYMENT_PROVIDER || "manual_ph",
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID || "",
  firebaseClientEmail: process.env.FIREBASE_CLIENT_EMAIL || "",
  firebasePrivateKey: process.env.FIREBASE_PRIVATE_KEY || "",
  firebaseVapidKey: process.env.FIREBASE_VAPID_KEY || "",
  smtpHost: process.env.SMTP_HOST || "",
  semaphoreApiKey: process.env.SEMAPHORE_API_KEY || "",
  cancellationCutoffHours: 4,
};

