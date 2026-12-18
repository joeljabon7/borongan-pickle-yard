const express = require("express");
const path = require("path");
const fs = require("fs");
const QRCode = require("qrcode");
const db = require("../db/pool");
const { optionalAuth, authenticate, getClientIp } = require("../middleware/auth");
const { uploadProof, uploadDir, qrUploadDir } = require("../middleware/upload");
const { buildPaymentInstructions, getInstructionsForMethod } = require("../services/paymentGateway");
const { getSettings, getQrBlobByFileName } = require("../services/settings");
const { dispatchNotification } = require("../services/notifier");
const { logAudit } = require("../services/audit");
const { toISODate } = require("../utils/time");

const router = express.Router();

router.get("/instructions", async (_req, res) => {
  try {
    const settings = await getSettings();
    res.json({
      methods: buildPaymentInstructions(settings),
      enabledMethods: settings.enabled_payment_methods_list,
    });
  } catch {
    res.json({ methods: buildPaymentInstructions({}) });
  }
});

router.get("/qr", async (req, res) => {
  try {
    const method = String(req.query.method || "GCash").trim();
    const amount = Number(req.query.amount || 0);
    const ref = String(req.query.ref || "").trim();
    const settings = await getSettings();
    const instructions = getInstructionsForMethod(method, settings);

    if (instructions.qrImageUrl) {
      const safeName = path.basename(instructions.qrImageUrl);
      const target = path.join(qrUploadDir, safeName);
      if (fs.existsSync(target)) {
        return res.sendFile(target);
      }
      const blob = await getQrBlobByFileName(safeName);
      if (blob) {
        res.setHeader("Content-Type", blob.mimeType);
        return res.send(blob.buffer);
      }
    }

    const payload = [
      settings.app_name || "BORONGAN PICKLE YARD",
      `Method: ${method}`,
      `Account: ${instructions.accountName}`,
      `Number/Details: ${instructions.accountNumber}`,
      amount > 0 ? `Amount: PHP ${amount.toFixed(2)}` : null,
      ref ? `Ref: ${ref}` : null,
    ]
      .filter(Boolean)
      .join(" | ");

    const pngBuffer = await QRCode.toBuffer(payload, {
      type: "png",
      width: 240,
      margin: 2,
    });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-store");
    res.send(pngBuffer);
  } catch (err) {
    console.error("Payment QR generation error:", err);
    res.status(500).json({ error: "Failed to generate payment QR code." });
  }
});

router.get("/lookup", async (req, res) => {
  try {
    const queryStr = String(req.query.query || "").trim().toLowerCase();
    const refsParam = String(req.query.refs || "").trim();
    if (!queryStr && !refsParam) return res.json({ payments: [] });

    const resPayments = await db.query(
      `SELECT p.*, b.booking_reference, b.booking_date, b.start_time, b.end_time, b.booking_status,
              c.name AS court_name
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       JOIN courts c ON c.id = b.court_id
       ORDER BY p.created_at DESC`
    );

    const refSet = new Set(refsParam.split(",").map((r) => r.trim().toUpperCase()).filter(Boolean));
    const filtered = resPayments.rows.filter((p) => {
      if (queryStr) {
        return (
          p.reference_number.toLowerCase() === queryStr ||
          p.booking_reference.toLowerCase() === queryStr ||
          (p.payer_email && p.payer_email.toLowerCase() === queryStr) ||
          p.payer_contact.toLowerCase().includes(queryStr)
        );
      }
      return refSet.has(p.booking_reference.toUpperCase());
    });

    res.json({
      payments: filtered.map((p) => ({
        ...p,
        amount: Number(p.amount),
        booking_date: toISODate(p.booking_date),
      })),
    });
  } catch (err) {
    console.error("Payment lookup error:", err);
    res.status(500).json({ error: "Failed to look up payments." });
  }
});

router.post(
  "/:id/proof",
  optionalAuth,
  (req, res, next) => {
    uploadProof.single("proof")(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || "File upload validation failed." });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      const paymentId = Number(req.params.id);
      const customerRef = String(req.body.transactionId || "").trim();
      const remarks = String(req.body.remarks || "").trim();
      const bookingReference = String(req.body.bookingReference || "").trim().toUpperCase();

      const pRes = await db.query(
        `SELECT p.*, b.booking_reference
         FROM payments p
         JOIN bookings b ON b.id = p.booking_id
         WHERE p.id = $1`,
        [paymentId]
      );
      if (pRes.rows.length === 0) {
        return res.status(404).json({ error: "Payment record not found." });
      }
      const payment = pRes.rows[0];
      const isStaff = req.user && (req.user.role === "admin" || req.user.role === "manager");
      if (!isStaff && bookingReference !== payment.booking_reference.toUpperCase()) {
        return res.status(403).json({ error: "Booking reference verification failed for proof upload." });
      }
      if (!req.file) {
        return res.status(400).json({ error: "Please upload a proof of payment image (PNG, JPG, or WEBP)." });
      }
      if (!String(req.file.mimetype || "").startsWith("image/")) {
        return res.status(400).json({ error: "Proof of payment must be an image file (PNG, JPG, or WEBP)." });
      }

      if (req.file) {
        const fileDataBase64 = fs.existsSync(req.file.path)
          ? fs.readFileSync(req.file.path).toString("base64")
          : null;
        await db.query(
          `INSERT INTO payment_proofs (payment_id, file_name, original_name, mime_type, file_size, file_path, file_data, uploaded_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            paymentId,
            req.file.filename,
            req.file.originalname,
            req.file.mimetype,
            req.file.size,
            `/uploads/proofs/${req.file.filename}`,
            fileDataBase64,
            req.user ? req.user.id : null,
          ]
        );
      }

      const updRes = await db.query(
        `UPDATE payments
         SET payment_status = 'Awaiting Verification',
             gateway_transaction_id = COALESCE($1, gateway_transaction_id),
             remarks = COALESCE($2, remarks),
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [customerRef || null, remarks || null, paymentId]
      );

      await dispatchNotification({
        userId: null,
        title: `Proof Submitted (${payment.reference_number})`,
        message: `We received your payment proof for ${payment.reference_number}. Admin verification is in progress.`,
        notificationType: "payment_submitted",
        relatedBookingId: payment.booking_id,
        channels: ["in_app", "push"],
        userEmail: payment.payer_email,
        userMobile: payment.payer_contact,
      });

      await logAudit({
        userId: req.user ? req.user.id : null,
        action: "PAYMENT_PROOF_UPLOADED",
        entityType: "payments",
        entityId: paymentId,
        details: `Uploaded proof for ${payment.reference_number} (tx=${customerRef || "file"})`,
        ipAddress: getClientIp(req),
      });

      res.json({ message: "Payment proof uploaded and sent for verification.", payment: updRes.rows[0] });
    } catch (err) {
      console.error("Upload proof error:", err);
      res.status(500).json({ error: "Failed to save payment proof." });
    }
  }
);

router.get("/:id/receipt", optionalAuth, async (req, res) => {
  try {
    const paymentId = Number(req.params.id);
    const bookingRef = String(req.query.bookingReference || "").trim().toUpperCase();
    const resData = await db.query(
      `SELECT p.*, b.booking_reference, b.booking_date, b.start_time, b.end_time, b.duration_minutes,
              b.booking_type, b.player_count, b.court_id, b.hours_count,
              b.booking_status, b.qr_code_data, b.customer_name, b.customer_address, b.customer_contact, b.customer_email,
              c.name AS court_name, c.court_code
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       JOIN courts c ON c.id = b.court_id
       WHERE p.id = $1`,
      [paymentId]
    );
    if (resData.rows.length === 0) {
      return res.status(404).json({ error: "Receipt not found." });
    }
    const row = resData.rows[0];
    const isStaff = req.user && (req.user.role === "admin" || req.user.role === "manager");
    if (!isStaff && bookingRef !== row.booking_reference.toUpperCase()) {
      return res.status(403).json({ error: "Booking reference is required to view receipt." });
    }

    const bookingDateISO = toISODate(row.booking_date);
    let openPlayParticipants = [];
    if (row.booking_type === "open_play") {
      const pRes = await db.query(
        `SELECT DISTINCT b.id, b.booking_reference, b.customer_name, b.player_count,
                b.start_time, b.end_time, b.booking_status
         FROM booking_details bd
         JOIN bookings b ON b.id = bd.booking_id
         WHERE bd.court_id = $1 AND bd.slot_date = $2
           AND bd.active_slot_key IS NOT NULL
           AND b.booking_type = 'open_play'
         ORDER BY b.start_time ASC, b.id ASC`,
        [row.court_id, bookingDateISO]
      );
      openPlayParticipants = pRes.rows
        .filter((p) => p.start_time < row.end_time && p.end_time > row.start_time)
        .map((p) => ({
          booking_reference: p.booking_reference,
          customer_name: p.customer_name,
          player_count: Number(p.player_count || 1),
          start_time: p.start_time,
          end_time: p.end_time,
          booking_status: p.booking_status,
        }));
    }

    res.json({
      receipt: {
        ...row,
        booking_date: bookingDateISO,
        open_play_participants: openPlayParticipants,
      },
    });
  } catch (err) {
    console.error("Receipt error:", err);
    res.status(500).json({ error: "Failed to load receipt." });
  }
});

router.get("/proof-file/:fileName", authenticate, async (req, res) => {
  try {
    const safeName = path.basename(req.params.fileName);
    const target = path.join(uploadDir, safeName);
    if (fs.existsSync(target)) {
      return res.sendFile(target);
    }
    const dbRes = await db.query(
      `SELECT mime_type, file_data FROM payment_proofs
       WHERE file_name = $1 AND file_data IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
      [safeName]
    );
    const row = dbRes.rows[0];
    if (row && row.file_data) {
      res.setHeader("Content-Type", row.mime_type || "image/png");
      return res.send(Buffer.from(row.file_data, "base64"));
    }
    return res.status(404).json({ error: "File not found." });
  } catch (err) {
    console.error("Load proof file error:", err);
    return res.status(500).json({ error: "Failed to load proof image." });
  }
});

module.exports = router;
