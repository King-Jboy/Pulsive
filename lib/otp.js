/**
 * Phone OTP.
 *
 * The code is handed to the pluggable notifier (stubbed while the transport
 * is `log`) and only an HMAC of the code is stored. Ten minutes, five tries.
 */
const crypto = require("node:crypto");
const { hashOtp } = require("./nin");

const TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function requestOtp(db, { phone, purpose }) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const now = new Date();
  db.otps = db.otps || [];
  for (const row of db.otps) {
    if (row.phone === phone && row.purpose === purpose && !row.consumedAt) {
      row.consumedAt = now.toISOString();
    }
  }
  const row = {
    id: `otp_${crypto.randomBytes(6).toString("hex")}`,
    phone,
    purpose,
    codeHash: hashOtp(phone, code),
    expiresAt: new Date(now.getTime() + TTL_MS).toISOString(),
    attempts: 0,
    consumedAt: null,
    createdAt: now.toISOString(),
  };
  db.otps.unshift(row);
  db.otps = db.otps.slice(0, 500);
  return { row, code };
}

function verifyOtp(db, { phone, purpose, code }) {
  const row = (db.otps || []).find((o) => o.phone === phone && o.purpose === purpose && !o.consumedAt);
  if (!row) return { ok: false, status: 400, error: "Request a code first.", field: "code" };
  if (new Date(row.expiresAt).getTime() < Date.now()) {
    return { ok: false, status: 400, error: "That code has expired. Request a new one.", field: "code" };
  }
  if (row.attempts >= MAX_ATTEMPTS) {
    return { ok: false, status: 429, error: "Too many attempts. Request a new code.", field: "code" };
  }
  const given = hashOtp(phone, String(code || "").trim());
  const a = Buffer.from(row.codeHash);
  const b = Buffer.from(given);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    row.attempts += 1;
    return { ok: false, status: 400, error: "That code is not correct.", field: "code" };
  }
  row.consumedAt = new Date().toISOString();
  return { ok: true, phone, purpose };
}

module.exports = { requestOtp, verifyOtp, TTL_MS, MAX_ATTEMPTS };
