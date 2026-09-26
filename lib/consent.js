/**
 * Pulsive consent ledger and data-subject rights.
 *
 * A boolean called `consent` is not consent evidence. Under the NDPA consent
 * has to be specific, unbundled, affirmative, and withdrawable exactly as
 * easily as it was given - so every grant is recorded with its purpose, the
 * version of the notice it was given against, and when and how it happened.
 *
 * Purposes are deliberately separate. Consent to be matched to a blood
 * request is not consent to share a location, and neither is consent to be
 * contacted about one.
 */
const crypto = require("node:crypto");

/** The purposes a person can agree to, and what each one actually authorises. */
const PURPOSES = {
  identity_verification: "Checking your identity against the national identity register",
  donor_registry: "Keeping you in the register of blood donors",
  blood_matching: "Being matched to blood requests by blood type and state",
  location_sharing: "Sharing your approximate location so we can tell you about requests nearby",
  hospital_sharing: "Sharing your name and phone number with a hospital you donate to",
  notifications: "Sending you SMS about matching requests",
};

/** Purposes with no lawful basis to substitute for consent. */
const REQUIRED_FOR_DONOR = [
  "identity_verification",
  "donor_registry",
  "blood_matching",
  "hospital_sharing",
  "notifications",
];

const NOTICE_VERSION = "2026-09-26";

const grantedPurposes = (records, subjectId) =>
  new Set(
    (records || [])
      .filter((r) => r.subjectId === subjectId && r.granted && !r.withdrawnAt)
      .map((r) => r.purpose)
  );

const missingPurposes = (records, subjectId, required) =>
  required.filter((p) => !grantedPurposes(records, subjectId).has(p));

/** Record one grant. Withdrawal is a new record, never a delete: the history is the evidence. */
function grant(db, { subjectType, subjectId, purpose, method = "checkbox", ip = null, userAgent = null }) {
  if (!PURPOSES[purpose]) throw new Error(`Unknown consent purpose: ${purpose}`);
  db.consent = db.consent || [];
  const record = {
    id: `cns_${crypto.randomBytes(6).toString("hex")}`,
    subjectType,
    subjectId,
    purpose,
    purposeText: PURPOSES[purpose],
    granted: true,
    method,
    noticeVersion: NOTICE_VERSION,
    ip,
    userAgent,
    at: new Date().toISOString(),
    withdrawnAt: null,
  };
  db.consent.unshift(record);
  return record;
}

function withdraw(db, { subjectId, purpose, ip = null }) {
  const live = (db.consent || []).filter(
    (r) => r.subjectId === subjectId && r.granted && !r.withdrawnAt && (!purpose || r.purpose === purpose)
  );
  if (!live.length) return { withdrawn: 0 };
  const at = new Date().toISOString();
  live.forEach((r) => {
    r.withdrawnAt = at;
    r.withdrawnFromIp = ip;
  });
  return { withdrawn: live.length, at, purposes: live.map((r) => r.purpose) };
}

const historyFor = (db, subjectId) => (db.consent || []).filter((r) => r.subjectId === subjectId);

module.exports = { PURPOSES, REQUIRED_FOR_DONOR, NOTICE_VERSION, grantedPurposes, missingPurposes, grant, withdraw, historyFor };
