/**
 * Keyed NIN digest.
 *
 * An 11-digit NIN is a small key space: a plain SHA-256 can be reversed by
 * trying every number. HMAC-SHA256 with a server-only pepper cannot. The raw
 * NIN is never written down; callers persist only this digest.
 *
 * PULSIVE_PEPPER must stay stable. Changing it orphans every donor, because
 * the digest is the identifier.
 */
const crypto = require("node:crypto");

function pepper() {
  return process.env.PULSIVE_PEPPER
    || process.env.PULSIVE_TICKET_SECRET
    || "pulsive-dev-secret-change-me";
}

function hashNin(nin, key = pepper()) {
  const secret = key == null ? "" : String(key);
  if (!secret) {
    throw new Error("PULSIVE_PEPPER is required to hash a NIN.");
  }
  return crypto.createHmac("sha256", secret).update(`nin:${nin}`).digest("hex");
}

/** OTP codes use the same pepper so a database leak does not reveal them. */
function hashOtp(phone, code, key = pepper()) {
  const secret = key == null ? "" : String(key);
  if (!secret) throw new Error("PULSIVE_PEPPER is required to hash an OTP.");
  return crypto.createHmac("sha256", secret).update(`otp:${phone}:${code}`).digest("hex");
}

module.exports = { pepper, hashNin, hashOtp };
