const express = require("express");
const fs = require("fs");
const path = require("path");
const { getSettings, getQrBlobByFileName } = require("../services/settings");
const { qrUploadDir } = require("../middleware/upload");

const router = express.Router();

router.get("/", async (_req, res) => {
  try {
    const settings = await getSettings();
    res.json({ settings });
  } catch (err) {
    console.error("Get settings error:", err);
    res.status(500).json({ error: "Failed to load web app settings." });
  }
});

router.get("/payment-qr/:fileName", async (req, res) => {
  try {
    const safeName = path.basename(String(req.params.fileName || ""));
    if (!safeName) return res.status(400).json({ error: "Invalid file name." });
    const target = path.join(qrUploadDir, safeName);
    if (fs.existsSync(target)) {
      return res.sendFile(target);
    }
    const blob = await getQrBlobByFileName(safeName);
    if (blob) {
      res.setHeader("Content-Type", blob.mimeType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.send(blob.buffer);
    }
    return res.status(404).json({ error: "QR image not found." });
  } catch (err) {
    console.error("Load payment QR error:", err);
    return res.status(500).json({ error: "Failed to load QR image." });
  }
});

module.exports = router;

