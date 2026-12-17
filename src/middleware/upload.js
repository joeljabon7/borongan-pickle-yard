const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");

const uploadDir = path.join(__dirname, "../../uploads/proofs");
const qrUploadDir = path.join(__dirname, "../../uploads/qr");
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(qrUploadDir, { recursive: true });

const ALLOWED_MIME = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["application/pdf", ".pdf"],
]);

const ALLOWED_QR_MIME = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
]);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const ext = ALLOWED_MIME.get(file.mimetype) || ".bin";
    const unique = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
    cb(null, `proof-${unique}${ext}`);
  },
});

const qrStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, qrUploadDir),
  filename: (_req, file, cb) => {
    const ext = ALLOWED_QR_MIME.get(file.mimetype) || ".png";
    const unique = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
    cb(null, `qr-${unique}${ext}`);
  },
});

const uploadProof = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB max
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error("Only PNG, JPG, WEBP, or PDF payment proofs are allowed."));
    }
    cb(null, true);
  },
});

const uploadPaymentQr = multer({
  storage: qrStorage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB max
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_QR_MIME.has(file.mimetype)) {
      return cb(new Error("Only PNG, JPG, or WEBP QR code images are allowed."));
    }
    cb(null, true);
  },
});

module.exports = {
  uploadProof,
  uploadDir,
  uploadPaymentQr,
  qrUploadDir,
};

