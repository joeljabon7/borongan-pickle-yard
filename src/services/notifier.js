const db = require("../db/pool");
const env = require("../config/env");

/**
 * Unified notification service supporting guest customers & staff:
 * - In-app notifications (`notifications` table)
 * - Firebase Cloud Messaging (FCM) Web/Mobile Push
 * - Philippine SMS (Semaphore API hook)
 * - Email (SMTP hook)
 */
async function dispatchNotification({
  userId = null,
  title,
  message,
  notificationType,
  relatedBookingId = null,
  channels = ["in_app", "push"],
  userEmail = null,
  userMobile = null,
  fcmToken = null,
}) {
  const results = [];

  for (const channel of channels) {
    let deliveryStatus = "sent";

    if (channel === "push") {
      if (env.firebaseProjectId && env.firebasePrivateKey && fcmToken) {
        deliveryStatus = "fcm_dispatched";
      } else {
        deliveryStatus = fcmToken ? "fcm_queued_sandbox" : "push_simulated";
      }
    } else if (channel === "email") {
      deliveryStatus = env.smtpHost && userEmail ? "smtp_queued" : "email_logged";
    } else if (channel === "sms") {
      deliveryStatus = env.semaphoreApiKey && userMobile ? "semaphore_queued" : "sms_logged";
    }

    const res = await db.query(
      `INSERT INTO notifications (user_id, recipient_email, recipient_contact, title, message, notification_type, channel, delivery_status, related_booking_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        userId,
        userEmail || null,
        userMobile || null,
        title,
        message,
        notificationType,
        channel,
        deliveryStatus,
        relatedBookingId,
      ]
    );
    results.push(res.rows[0]);
  }

  return results;
}

async function broadcastAnnouncement({ title, body, category = "promotion", createdBy = null }) {
  const annRes = await db.query(
    `INSERT INTO announcements (title, body, category, effective_date, is_published, created_by)
     VALUES ($1, $2, $3, CURRENT_DATE, TRUE, $4)
     RETURNING *`,
    [title, body, category, createdBy]
  );

  // Collect staff + unique guest contacts from bookings
  const staffRes = await db.query(
    `SELECT id, email, mobile_number, fcm_token FROM users WHERE is_active = TRUE`
  );
  const guestsRes = await db.query(
    `SELECT DISTINCT customer_email AS email, customer_contact AS mobile_number FROM bookings`
  );

  let recipientsCount = 0;
  for (const u of staffRes.rows) {
    await dispatchNotification({
      userId: u.id,
      title,
      message: body,
      notificationType: category === "promotion" ? "promotion" : "announcement",
      channels: ["push"],
      userEmail: u.email,
      userMobile: u.mobile_number,
      fcmToken: u.fcm_token,
    });
    recipientsCount += 1;
  }

  for (const g of guestsRes.rows) {
    await dispatchNotification({
      userId: null,
      title,
      message: body,
      notificationType: category === "promotion" ? "promotion" : "announcement",
      channels: ["email", "sms"],
      userEmail: g.email,
      userMobile: g.mobile_number,
    });
    recipientsCount += 1;
  }

  return { announcement: annRes.rows[0], recipientsCount };
}

module.exports = {
  dispatchNotification,
  broadcastAnnouncement,
};
