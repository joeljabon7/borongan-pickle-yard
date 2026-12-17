const crypto = require("crypto");
const env = require("../config/env");

function buildPaymentInstructions(settings = {}) {
  const clubName = settings.app_name || "BORONGAN PICKLE YARD";
  const gcashName = settings.gcash_account_name || clubName;
  const gcashNum = settings.gcash_number || "+63 917 100 0001";
  const mayaName = settings.maya_account_name || clubName;
  const mayaNum = settings.maya_number || "+63 917 100 0002";
  const bankDetails = settings.bank_account_details || "BDO Savings: 0045-8012-9931 (InstaPay / PESONet)";

  return {
    GCash: {
      accountName: gcashName,
      accountNumber: gcashNum,
      qrImageUrl: settings.gcash_qr_image || "",
      steps: [
        "Open your GCash app and tap 'Send Money' -> 'Express Send' or scan the GCash QR code.",
        `Send the exact amount in PHP (₱) to ${gcashNum} (${gcashName}).`,
        "Include your Reference Number in the GCash message field.",
        "Take a screenshot of the confirmation and upload it below for verification.",
      ],
    },
    Maya: {
      accountName: mayaName,
      accountNumber: mayaNum,
      qrImageUrl: settings.maya_qr_image || "",
      steps: [
        "Open your Maya app and choose 'Send Money' or scan the Maya QR code.",
        `Enter Maya number ${mayaNum} (${mayaName}) and the exact total amount.`,
        "Save your Maya transaction receipt and upload it below.",
      ],
    },
    "Bank Transfer": {
      accountName: clubName,
      accountNumber: bankDetails,
      qrImageUrl: settings.bank_qr_image || "",
      steps: [
        `Transfer via InstaPay or PESONet to ${bankDetails} (or scan the QRPh / bank QR code if shown).`,
        "Use your Booking Reference / Payment Reference as transfer remarks.",
        "Upload a screenshot or PDF of your bank transfer confirmation.",
      ],
    },
    "Cash Payment": {
      accountName: `Front Desk Cashier — ${clubName}`,
      accountNumber: "Pay at Facility Reception",
      steps: [
        "Present your Booking Reference or QR Pass to our reception cashier.",
        "Pay in Philippine Pesos (₱) at least 30 minutes before your scheduled slot.",
        "Staff will mark your booking as Paid and issue an official receipt.",
      ],
    },
    "Pay at Venue": {
      accountName: `Court Side Reception — ${clubName}`,
      accountNumber: "Pay Upon Arrival (GCash / Maya / Cash)",
      steps: [
        "Arrive 15 minutes before play and present your QR Pass at reception.",
        "Settle via Cash, GCash QR, or Maya QR before stepping onto the court.",
      ],
    },
  };
}

function generatePaymentReference() {
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `PH-PAY-${Date.now().toString().slice(-6)}-${rand}`;
}

function generateReceiptNumber() {
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `OR-${new Date().getFullYear()}-${rand}`;
}

function getInstructionsForMethod(method, settings = {}) {
  const all = buildPaymentInstructions(settings);
  return all[method] || all["Pay at Venue"];
}

async function createGatewayCheckoutSession({ referenceNumber, amount, method, bookingReference, settings = {} }) {
  return {
    provider: env.paymentProvider,
    referenceNumber,
    bookingReference,
    amount,
    currency: "PHP",
    method,
    checkoutUrl: null,
    instructions: getInstructionsForMethod(method, settings),
  };
}

module.exports = {
  buildPaymentInstructions,
  generatePaymentReference,
  generateReceiptNumber,
  getInstructionsForMethod,
  createGatewayCheckoutSession,
};
