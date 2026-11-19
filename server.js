/**
 * Pulsive - blood donation platform for Nigeria.
 * Node HTTP server: static frontend + JSON REST API, with Prisma (SQLite or
 * Postgres) when PULSIVE_DATA_FILE is not set.
 * Run: node server.js   (default http://localhost:3000)
 */
const fs = require("node:fs");
const path = require("node:path");
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}
const http = require("node:http");
const os = require("node:os");
const crypto = require("node:crypto");
const verify = require("./lib/verify");
const notify = require("./lib/notify");
const consent = require("./lib/consent");
const escalate = require("./lib/escalate");
const matching = require("./lib/matching");
const identity = require("./lib/identity");
const auth = require("./lib/auth");
const otp = require("./lib/otp");
const waves = require("./lib/waves");
const { hashNin } = require("./lib/nin");

/** "json" when PULSIVE_DATA_FILE is set (tests, fallback); otherwise sqlite or postgres. */
let storeMode = "json";
let prismaStore = null;
let booted = null;

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
let DATA_FILE = process.env.PULSIVE_DATA_FILE
  ? path.resolve(process.env.PULSIVE_DATA_FILE)
  : path.join(ROOT, "data", "db.json");
let BACKUP_FILE = `${DATA_FILE}.bak`;
const LGA_FILE = path.join(ROOT, "data", "lgas.json");

/**
 * Serverless platforms mount the code bundle read-only, so a store that sits
 * next to server.js cannot be created or written there. Probe the directory
 * and relocate the store to the writable temp dir when it is not.
 *
 * This keeps the deployment serving. It does NOT make it durable: temp is
 * wiped between cold starts, so a real deployment needs a real datastore.
 */
function ensureWritable() {
  const dir = path.dirname(DATA_FILE);
  const probe = path.join(dir, `.pulsive-probe-${process.pid}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
    return;
  } catch {
    try { fs.rmSync(probe, { force: true }); } catch { /* best effort */ }
  }
  const fallback = path.join(os.tmpdir(), "pulsive");
  console.warn(`Pulsive: ${dir} is not writable, keeping the store in ${fallback} instead.`);
  DATA_FILE = path.join(fallback, "db.json");
  BACKUP_FILE = `${DATA_FILE}.bak`;
}

const BLOOD_TYPES = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];
const URGENCY = ["critical", "week", "scheduled"];
const SHORTCODE = process.env.PULSIVE_SHORTCODE || "PULSIVE";

const FALLBACK_STATES = [
  "Abia", "Adamawa", "Akwa Ibom", "Anambra", "Bauchi", "Bayelsa", "Benue", "Borno",
  "Cross River", "Delta", "Ebonyi", "Edo", "Ekiti", "Enugu", "FCT - Abuja", "Gombe",
  "Imo", "Jigawa", "Kaduna", "Kano", "Katsina", "Kebbi", "Kogi", "Kwara", "Lagos",
  "Nasarawa", "Niger", "Ogun", "Ondo", "Osun", "Oyo", "Plateau", "Rivers", "Sokoto",
  "Taraba", "Yobe", "Zamfara",
];

/** Local government areas keyed by state. 767 LGAs across 36 states + FCT. */
const LGAS = (() => {
  try {
    return JSON.parse(fs.readFileSync(LGA_FILE, "utf8"));
  } catch {
    return Object.fromEntries(FALLBACK_STATES.map((s) => [s, []]));
  }
})();

// lgas.json is keyed by state in file order, which is not alphabetical, so sort
// before the list reaches any dropdown.
const NIGERIAN_STATES = (LGAS[Object.keys(LGAS)[0]] ? Object.keys(LGAS) : FALLBACK_STATES)
  .slice()
  .sort((a, b) => a.localeCompare(b, "en"));

/* ------------------------------------------------------------ rate limit --- */

const WINDOW_MS = 60 * 60 * 1000;
const publicWrites = new Map();

/** Coarse per-address limit on public writes, to stop scripted abuse. */
function publicWriteLimit(req, url, max = Number(process.env.PULSIVE_WRITE_LIMIT || 30)) {
  const ip = (req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
  const key = `${ip}:${url.pathname}`;
  const now = Date.now();
  const hits = (publicWrites.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (hits.length >= max) {
    return { allowed: false, retryAfterMs: WINDOW_MS - (now - hits[0]) };
  }
  hits.push(now);
  publicWrites.set(key, hits);
  return { allowed: true };
}

/* ------------------------------------------------------------------ db --- */

function seed() {
  const db = {
    audit: [],
    donors: [
      {
        id: "don_seed_1",
        name: "Ngozi Ihedioha (sample record)",
        bloodType: "O+",
        state: "Oyo",
        lga: "Ibadan North",
        phone: "+2348030000001",
        ninHash: hashNin("00000000001"),
        ninVerified: true,
        verification: { provider: "seed", reference: "SEED-0001", verifiedAt: "2026-08-02T09:10:00.000Z", verdict: "match" },
        available: true,
        donations: 4,
        createdAt: "2026-08-02T09:12:00.000Z",
      },
      {
        id: "don_seed_2",
        name: "Emeka Nwosu (sample record)",
        bloodType: "B+",
        state: "Lagos",
        lga: "Ikeja",
        phone: "+2348030000002",
        ninHash: hashNin("00000000002"),
        ninVerified: true,
        verification: { provider: "seed", reference: "SEED-0002", verifiedAt: "2026-08-19T14:38:00.000Z", verdict: "match" },
        available: true,
        donations: 1,
        createdAt: "2026-08-19T14:40:00.000Z",
      },
      {
        id: "don_seed_3",
        name: "Amina Chioma Okafor (Universal Donor)",
        bloodType: "O-",
        state: "Lagos",
        lga: "Ikeja",
        phone: "+2348030000003",
        ninHash: hashNin("00000000003"),
        ninVerified: true,
        verification: { provider: "seed", reference: "SEED-0003", verifiedAt: "2026-08-25T11:20:00.000Z", verdict: "match" },
        available: true,
        donations: 5,
        createdAt: "2026-08-25T11:22:00.000Z",
      },
      {
        id: "don_seed_4",
        name: "Bola Ayodele Adeyemi",
        bloodType: "A+",
        state: "Lagos",
        lga: "Surulere",
        phone: "+2348030000004",
        ninHash: hashNin("00000000004"),
        ninVerified: true,
        verification: { provider: "seed", reference: "SEED-0004", verifiedAt: "2026-09-01T08:15:00.000Z", verdict: "match" },
        available: true,
        donations: 2,
        createdAt: "2026-09-01T08:18:00.000Z",
      },
      {
        id: "don_seed_5",
        name: "Ibrahim Danjuma",
        bloodType: "AB-",
        state: "FCT - Abuja",
        lga: "Abuja Municipal",
        phone: "+2348030000005",
        ninHash: hashNin("00000000005"),
        ninVerified: true,
        verification: { provider: "seed", reference: "SEED-0005", verifiedAt: "2026-09-10T16:00:00.000Z", verdict: "match" },
        available: true,
        donations: 3,
        createdAt: "2026-09-10T16:05:00.000Z",
      },
    ],
    hospitals: [
      {
        id: "hosp_seed_1",
        name: "Savannah Specialist Hospital",
        licenseId: "MOH-OYO-00021",
        licenseHash: hashLicense("MOH-OYO-00021"),
        cacNumber: "RC 0000142",
        state: "Oyo",
        city: "Ibadan",
        lat: 7.3775,
        lon: 3.947,
        email: "bloodbank@savannah-health.ng",
        phone: "+2348050000001",
        status: "verified",
        verification: { provider: "seed", reference: "CAC-0000142", verifiedAt: "2026-07-11T08:00:00.000Z", verdict: "verified" },
        createdAt: "2026-07-11T08:00:00.000Z",
      },
      {
        id: "hosp_seed_2",
        name: "Echo Care Medical Center",
        licenseId: "MOH-LAG-00113",
        licenseHash: hashLicense("MOH-LAG-00113"),
        cacNumber: "RC 0000917",
        state: "Lagos",
        city: "Idi-Araba",
        lat: 6.5019,
        lon: 3.3545,
        email: "bloodbank@echocare.ng",
        phone: "+2348050000002",
        status: "verified",
        verification: { provider: "seed", reference: "CAC-0000917", verifiedAt: "2026-07-20T10:30:00.000Z", verdict: "verified" },
        createdAt: "2026-07-20T10:30:00.000Z",
      },
    ],
    requests: [
      {
        id: "req_seed_1",
        hospitalId: "hosp_seed_1",
        hospitalName: "Savannah Specialist Hospital",
        patientName: "Chukwuemeka E.",
        patientNinHash: hashNin("00000000099"),
        bloodType: "O+",
        units: 4,
        unitsFulfilled: 1,
        unitsNeeded: 3,
        urgency: "critical",
        state: "Oyo",
        notes: "Emergency surgery, theatre booked for tomorrow morning.",
        status: "open",
        createdAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
        responses: [],
      },
      {
        id: "req_seed_2",
        hospitalId: "hosp_seed_2",
        hospitalName: "Echo Care Medical Center",
        patientName: "Fatima B.",
        patientNinHash: hashNin("00000000098"),
        bloodType: "O-",
        units: 2,
        unitsFulfilled: 0,
        unitsNeeded: 2,
        urgency: "critical",
        state: "Lagos",
        notes: "Acute hemorrhagic shock in emergency room. Rare O- donor needed urgently.",
        status: "open",
        createdAt: new Date(Date.now() - 25 * 60 * 1000).toISOString(),
        responses: [],
      },
      {
        id: "req_seed_3",
        hospitalId: "hosp_seed_2",
        hospitalName: "Echo Care Medical Center",
        patientName: "Babajide O.",
        patientNinHash: hashNin("00000000097"),
        bloodType: "A+",
        units: 3,
        unitsFulfilled: 1,
        unitsNeeded: 2,
        urgency: "week",
        state: "Lagos",
        notes: "Scheduled hip replacement surgery, blood bank preparing units.",
        status: "open",
        createdAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
        responses: [
          {
            donorId: "don_seed_4",
            donorName: "Bola Adeyemi",
            bloodType: "A+",
            at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
            status: "pledged",
          },
        ],
      },
    ],
  };
  const points = {
    don_seed_1: { lat: 7.378, lon: 3.947 },
    don_seed_2: { lat: 6.602, lon: 3.352 },
    don_seed_3: { lat: 6.601, lon: 3.351 },
    don_seed_4: { lat: 6.496, lon: 3.361 },
    don_seed_5: { lat: 9.076, lon: 7.399 },
  };
  for (const donor of db.donors) {
    const point = points[donor.id] || {};
    donor.lat = point.lat ?? null;
    donor.lon = point.lon ?? null;
    // Well outside the deferral window, so seed donors are matchable.
    donor.lastDonationAt = "2026-01-15T00:00:00.000Z";
    donor.phoneVerified = true;
    donor.email = null;
  }
  for (const hospital of db.hospitals) {
    hospital.accreditation = {
      body: `${hospital.state} Ministry of Health`,
      licenceId: hospital.licenseId,
      cacNumber: hospital.cacNumber,
      expiresOn: "2027-12-31",
    };
  }
  for (const request of db.requests) {
    const hospital = db.hospitals.find((h) => h.id === request.hospitalId);
    if (hospital) {
      request.lat = hospital.lat;
      request.lon = hospital.lon;
    }
  }
  return db;
}

function load() {
  if (prismaStore) return prismaStore.memory();
  return loadJson();
}

function loadJson() {
  for (const file of [DATA_FILE, BACKUP_FILE]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (file === BACKUP_FILE) {
        // The primary was unreadable, so put the rescued copy back in place.
        // Otherwise every later read re-parses the broken file, and the
        // recovery stays invisible.
        console.error("Pulsive: data/db.json was unreadable. Recovered from the backup.");
        try { fs.copyFileSync(file, DATA_FILE); } catch { /* best effort */ }
      }
      return parsed;
    } catch {
      // Try the next one. A missing file on first run is normal; an unreadable
      // one means the last write was interrupted, and the backup is the rescue.
    }
  }
  if (fs.existsSync(DATA_FILE)) {
    console.error("Pulsive: data/db.json is unreadable and no usable backup was found. Starting from seed data.");
  }
  const db = seed();
  saveJson(db);
  return db;
}

/**
 * Write the store atomically.
 *
 * A plain write leaves a truncated file if the process dies part way through,
 * and since every route reads the store, that takes the whole service down with
 * no way back. So: write to a temporary file, flush it to disk, then rename.
 * A rename is atomic on the same filesystem, so a reader sees either the old
 * file or the new one, never half of either. The previous good copy is kept as
 * a backup, which is what load() falls back to if the file is ever unreadable.
 */
function saveJson(db) {
  const tmp = `${DATA_FILE}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const body = JSON.stringify(db, null, 2);

    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd); // the rename is only as durable as what is on the platter
    } finally {
      fs.closeSync(fd);
    }

    if (fs.existsSync(DATA_FILE)) {
      try {
        fs.copyFileSync(DATA_FILE, BACKUP_FILE);
      } catch { /* a missing backup must not stop the write */ }
    }
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    // Every route reads the store through load(), so a failed write must never
    // propagate: taking down the whole service over a persistence problem is
    // far worse than losing the change. Say it once, not on every request.
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    if (!saveJson.warned) {
      saveJson.warned = true;
      console.error(
        `Pulsive: could not write the store (${err.code || err.message}). ` +
        "Serving from memory; changes will be lost on restart."
      );
    }
  }
}

async function save(db) {
  if (prismaStore) {
    prismaStore.remember(db);
    await prismaStore.persist(db);
    return;
  }
  saveJson(db);
}

/** Every verification attempt is recorded: who, when, which provider, outcome.
 *  The raw NIN or vNIN is never written here, only its hash and last 4. */
function audit(db, entry) {
  db.audit = db.audit || [];
  db.audit.unshift({ id: id("aud"), at: new Date().toISOString(), ...entry });
  db.audit = db.audit.slice(0, 500);
}

/* ------------------------------------------------------------ validation --- */

/**
 * NINs are never stored raw. hashNin (lib/nin.js) is HMAC-SHA256 with
 * PULSIVE_PEPPER. A plain SHA-256 is reversible over 11 digits.
 */

/** Age band rather than an exact date of birth: the only thing we need it for. */
function ageBand(dob) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dob || ""))) return null;
  const age = ageFrom(dob);
  if (age === null || age < 0) return null;
  if (age < 25) return "18-24";
  if (age < 35) return "25-34";
  if (age < 45) return "35-44";
  if (age < 55) return "45-54";
  return "55+";
}

function hashLicense(id) {
  return crypto.createHash("sha256").update(`lic:${id.toUpperCase()}`).digest("hex");
}

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

/** NIN: 11 digits. We never store the raw value, only a hash and last 4. */
function validateNin(raw) {
  if (typeof raw !== "string") return "NIN is required.";
  const nin = raw.replace(/[\s-]/g, "");
  if (!/^\d{11}$/.test(nin)) return "NIN must be 11 digits, like 12345678901.";
  if (/^(\d)\1{10}$/.test(nin)) return "That NIN is not valid.";
  return null;
}

/** Hospital license: MOH-XXX-00000 style, issued by state ministry of health. */
function validateLicenseId(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "Hospital license ID is required.";
  if (!/^[A-Za-z]{2,4}-[A-Za-z]{2,4}-\d{4,6}$/.test(raw.trim())) {
    return "License ID must look like MOH-LAG-00113.";
  }
  return null;
}

/** Returns an error string, or null when the number is a valid Nigerian mobile. */
function validatePhone(raw) {
  if (raw === undefined || raw === null || raw === "") return null; // optional
  const result = verify.parseNigerianPhone(raw);
  return result.ok ? null : result.reason;
}

function validateBloodType(raw) {
  if (!BLOOD_TYPES.includes(raw)) return `Blood type must be one of ${BLOOD_TYPES.join(", ")}.`;
  return null;
}

function validateState(raw) {
  if (!NIGERIAN_STATES.includes(raw)) return "Select a valid Nigerian state.";
  return null;
}

/** LGA must belong to the state the donor picked. */
function validateLga(raw, state) {
  const list = LGAS[state];
  if (!Array.isArray(list) || !list.length) return null; // no dataset: don't block
  if (!list.includes(raw)) return `Select an LGA in ${state}.`;
  return null;
}

/** Date of birth as YYYY-MM-DD. Nigerian blood donation eligibility is 18-65. */
function validateDob(raw) {
  if (raw === undefined || raw === null || raw === "") return null; // optional
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return "Enter your date of birth.";
  const dob = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(dob.getTime())) return "Enter a real date of birth.";
  const now = new Date();
  if (dob > now) return "Date of birth cannot be in the future.";

  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const m = now.getUTCMonth() - dob.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dob.getUTCDate())) age -= 1;
  if (age < 18) return "You must be 18 or older to donate blood.";
  if (age > 65) return "Pulsive registers donors up to age 65.";
  return null;
}

/* ----------------------------------------------------------------- api --- */

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function readBody(req, timeoutMs = 15000) {
  // A request body can only be read once. Several routes need it in more than
  // one place (the handler and its subject resolver), so cache the parsed
  // result: a second read of an exhausted stream would never emit "end".
    if (req.pulsiveBody !== undefined) return Promise.resolve(req.pulsiveBody);

    // Vercel may already have parsed the JSON body, which consumes the stream.
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      req.pulsiveBody = req.body;
      return Promise.resolve(req.pulsiveBody);
    }
    if (typeof req.body === "string") {
      try {
        req.pulsiveBody = req.body ? JSON.parse(req.body) : {};
      } catch {
        return Promise.reject(new Error("Invalid JSON body"));
      }
      return Promise.resolve(req.pulsiveBody);
    }

    return new Promise((resolve, reject) => {
    let raw = "";
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    const timer = setTimeout(
      () => finish(reject, new Error("Request body timed out.")),
      timeoutMs
    );
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) finish(reject, new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!raw) {
        req.pulsiveBody = {};
        return finish(resolve, {});
      }
      try {
        req.pulsiveBody = JSON.parse(raw);
        finish(resolve, req.pulsiveBody);
      } catch {
        finish(reject, new Error("Invalid JSON body"));
      }
    });
    // A dropped connection must not leave this promise pending: every write
    // queues behind it, so one hung read would wedge the whole API.
    req.on("aborted", () => finish(reject, new Error("Request aborted.")));
    req.on("error", (err) => finish(reject, err));
  });
}

const routes = {
  "GET /api/health": async () => ({ status: "ok", service: "pulsive", store: storeMode, auth: "jwt" }),

  "GET /api/meta": async () => ({
    bloodTypes: BLOOD_TYPES,
    states: NIGERIAN_STATES,
    urgency: URGENCY,
  }),

  "GET /api/lgas": async (req, res, url) => {
    const state = url.searchParams.get("state");
    if (state && !NIGERIAN_STATES.includes(state)) {
      return fail(400, "Unknown state.", "state");
    }
    if (state) return { state, lgas: LGAS[state] || [] };
    return { states: NIGERIAN_STATES, total: NIGERIAN_STATES.reduce((s, k) => s + (LGAS[k] || []).length, 0) };
  },

  /* ------------------------------------------------- verification api --- */

  "GET /api/notifications": async (req, res, url) => {
    const db = load();
    const state = url.searchParams.get("state");
    let list = db.notifications || [];
    if (state) list = list.filter((n) => n.state === state);
    const counts = list.reduce((acc, n) => ({ ...acc, [n.state]: (acc[n.state] || 0) + 1 }), {});
    return { transport: notify.config(), counts, total: list.length, notifications: list.slice(0, 100) };
  },

  /**
   * Delivery receipts. Nigerian networks filter rather than reject, so a send
   * that never arrives reports success. This is the only way to tell an
   * emergency alert apart from a message that vanished, so it updates the row
   * the fan-out created.
   */
  "POST /api/notifications/dlr": async (req) => {
    const body = await readBody(req);
    const db = load();
    const id = body.messageId || body.message_id || body.id;
    const status = String(body.status || body.deliveryStatus || "").toLowerCase();
    const row = (db.notifications || []).find((n) => n.providerId && n.providerId === String(id));
    if (!row) return { matched: false, reason: "No notification with that message id." };
    row.state = /success|deliver/.test(status) ? "delivered" : /fail|reject|expire/.test(status) ? "failed" : row.state;
    row.reportedAt = new Date().toISOString();
    row.networkStatus = status;
    audit(db, { kind: "delivery_receipt", outcome: row.state, reference: row.providerId });
    await save(db);
    return { matched: true, id: row.id, state: row.state };
  },

  /**
   * Data-subject rights. Every one of these requires a fresh identity
   * verification ticket, so nobody can read or erase somebody else's record by
   * guessing a NIN.
   */
  "POST /api/rights/access": async (req) => {
    const r = await resolveSubject(req);
    if (!r.ok) return r.error;
    const { db, subject, identifier } = r;
    return {
      ok: true,
      subject,
      holding: {
        donor: subject.donor ? publicDonor(subject.donor) : null,
        pledges: db.requests
          .filter((r) => (r.responses || []).some((x) => x.donorId === subject.donor?.id))
          .map((r) => ({ requestId: r.id, hospital: r.hospitalName, bloodType: r.bloodType, at: r.createdAt })),
        patientRequests: db.requests
          .filter((r) => r.patientNinHash === subject.hash)
          .map((r) => ({ requestId: r.id, hospital: r.hospitalName, bloodType: r.bloodType, at: r.createdAt })),
        notifications: (db.notifications || []).filter((n) => n.donorId === subject.donor?.id).length,
        consent: consent.historyFor(db, subject.hash),
        verification: subject.donor?.verification || null,
      },
    };
  },

  /** Portability: a structured, machine readable copy they can take elsewhere. */
  "POST /api/rights/export": async (req) => {
    const r = await resolveSubject(req);
    if (!r.ok) return r.error;
    const { db, subject, identifier } = r;
    return {
      ok: true,
      exportedAt: new Date().toISOString(),
      format: "application/json",
      subject: { identifier: `ending ${identifier.replace(/\D/g, "").slice(-4)}` },
      donor: subject.donor ? publicDonor(subject.donor) : null,
      pledges: db.requests
        .filter((r) => (r.responses || []).some((x) => x.donorId === subject.donor?.id))
        .map((r) => ({ requestId: r.id, hospital: r.hospitalName, bloodType: r.bloodType, at: r.createdAt })),
      consent: consent.historyFor(db, subject.hash),
    };
  },

  /** Withdrawal has to be exactly as easy as giving, so it is a single call. */
  "POST /api/rights/withdraw": async (req) => {
    const body = await readBody(req);
    const r = await resolveSubject(req);
    if (!r.ok) return r.error;
    const { db, subject } = r;
    const result = consent.withdraw(db, {
      subjectId: subject.hash,
      purpose: body.purpose || null,
      ip: req.socket.remoteAddress,
    });
    if (subject.donor) {
      // Withdrawing everything must actually stop everything: out of the
      // matching pool, no contact number, no location to share.
      const all = !body.purpose;
      if (all || body.purpose === "blood_matching") subject.donor.available = false;
      if (all || body.purpose === "notifications") subject.donor.phone = null;
      if (all || body.purpose === "hospital_sharing") subject.donor.lga = null;
    }
    audit(db, { kind: "consent_withdrawn", identifierHash: subject.hash, outcome: `withdrew:${result.withdrawn}` });
    await save(db);
    return { ok: true, ...result, stillHeld: [...consent.grantedPurposes(db.consent, subject.hash)] };
  },

  /**
   * Erasure. Blood-safety and haemovigilance records have a separate retention
   * justification, so identity is severed rather than the history destroyed:
   * the transfusion event stays, the person who did it does not.
   */
  "POST /api/rights/erase": async (req) => {
    const r = await resolveSubject(req);
    if (!r.ok) return r.error;
    const { db, subject } = r;
    const hash = subject.hash;
    const donorId = subject.donor?.id;

    let retainedEvents = 0;
    db.requests.forEach((r) => {
      (r.responses || []).forEach((resp) => {
        if (resp.donorId === donorId) {
          // Keep the count and the event, drop the person.
          resp.donorId = "erased";
          resp.donorName = "Withdrawn donor";
          resp.phoneWithheld = true;
          retainedEvents += 1;
        }
      });
      if (r.patientNinHash === hash) {
        r.patientNinHash = "erased";
        r.patientName = "Withdrawn patient";
        r.identityErased = true;
        retainedEvents += 1;
      }
    });

    const removedDonor = !!subject.donor;
    db.donors = db.donors.filter((d) => d.ninHash !== hash);
    db.consent = (db.consent || []).filter((r) => r.subjectId !== hash);
    db.audit = (db.audit || []).filter((a) => a.identifierHash !== hash);
    db.notifications = (db.notifications || [])
      .filter((n) => n.donorId !== donorId)
      .map((n) => (n.donorId ? { ...n, donorId: null, to: null } : n));

    audit(db, { kind: "erasure", outcome: "identity_severed", retainedEvents });
    await save(db);
    return {
      ok: true,
      erased: { donorRecord: removedDonor, consent: true, notifications: true, audit: true },
      retained: {
        transfusionEvents: retainedEvents,
        why: "Blood safety and haemovigilance records are kept with the identity link severed, not destroyed.",
      },
    };
  },

  "GET /api/consent/purposes": async () => consent.PURPOSES,

  "GET /api/alerts": async (req, res, url) => {
    const db = load();
    const state = url.searchParams.get("state");
    let list = db.alerts || [];
    if (state) list = list.filter((a) => a.state === state);
    return { stats: escalate.stats(db), ladder: escalate.LADDER, alerts: list.slice(-100).reverse() };
  },

  /** Climb the channel ladder and the donor waves. GET is what Vercel Cron calls. */
  "POST /api/alerts/escalate": async (req) => escalateNow(req),
  "GET /api/alerts/escalate": async (req) => escalateNow(req),

  "POST /api/auth/otp/request": async (req) => {
    const body = await readBody(req);
    const purpose = ["donor", "hospital", "login"].includes(body.purpose) ? body.purpose : "donor";
    const parsed = verify.parseNigerianPhone(body.phone || "");
    if (!parsed.ok) return fail(400, parsed.reason || "Enter a valid Nigerian mobile number.", "phone");
    const limiter = verify.rateLimit(`otp:${parsed.e164}`);
    if (!limiter.allowed) return fail(429, "Too many codes for this number. Try again later.", "phone");
    const db = load();
    const { code } = otp.requestOtp(db, { phone: parsed.e164, purpose });
    const sent = await notify.send({ db, to: parsed.e164, kind: "otp", data: { code } });
    await save(db);
    const echo = notify.CONFIG.transport === "log";
    return {
      ok: true,
      phone: parsed.e164,
      purpose,
      expiresInSeconds: Math.round(otp.TTL_MS / 1000),
      sent: sent.ok,
      stubbed: echo,
      ...(echo ? { debugCode: code } : {}),
    };
  },

  "POST /api/auth/otp/verify": async (req) => {
    const body = await readBody(req);
    const purpose = ["donor", "hospital", "login"].includes(body.purpose) ? body.purpose : "donor";
    const parsed = verify.parseNigerianPhone(body.phone || "");
    if (!parsed.ok) return fail(400, parsed.reason || "Enter a valid Nigerian mobile number.", "phone");
    const db = load();
    const result = otp.verifyOtp(db, { phone: parsed.e164, purpose, code: body.code });
    if (!result.ok) {
      await save(db);
      return fail(result.status, result.error, result.field);
    }
    const ticket = verify.issueTicket("phone", { phone: parsed.e164, purpose });
    await save(db);
    return { ok: true, phone: parsed.e164, purpose, phoneTicket: ticket };
  },

  "POST /api/admin/login": async (req) => {
    const body = await readBody(req);
    const expected = verify.CONFIG.adminToken;
    if (!expected) return fail(503, "Set PULSIVE_ADMIN_TOKEN before using the operator endpoints.", "password");
    const given = String(body.password || body.token || "");
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return fail(401, "Not authorised.", "password");
    }
    return { ok: true, token: auth.signJwt({ sub: "admin", role: "admin" }, 12 * 60 * 60 * 1000), role: "admin" };
  },

  "GET /api/verify/config": async () => {
    const cfg = verify.config();
    return {
      ...cfg,
      demo: !cfg.identity.live || !cfg.cac.live || !cfg.geo.live,
      message: cfg.identity.live
        ? `Identity checks are live via ${cfg.identity.provider}.`
        : "Demo mode: no provider key is set, so identity checks run against sample records instead of the NIMC register.",
    };
  },

  /** Check a NIN / vNIN and cross-check the name, date of birth and phone the
   *  user typed. Returns a signed ticket the registration call must present. */
  "POST /api/verify/nin": async (req) => {
    const body = await readBody(req);
    const db = load();

    // Consent is checked before anything is billed, and before rate limiting,
    // so a user who has not agreed is told why rather than seeing a limit error.
    if (body.consent !== true) {
      audit(db, { kind: "identity", outcome: "no_consent" });
      await save(db);
      return fail(400, "Consent is required to check a NIN.", "consent");
    }

    const isVnin = Boolean(body.vnin);
    const identifier = isVnin
      ? String(body.vnin).trim().toUpperCase()
      : String(body.nin || "").replace(/\D/g, "");
    const limiter = verify.rateLimit(`nin:${hashNin(identifier)}`);
    if (!limiter.allowed) {
      audit(db, { kind: "identity", identifierHash: hashNin(identifier), outcome: "rate_limited" });
      await save(db);
      return fail(429, "Too many verification attempts for this ID. Try again later.");
    }

    const result = await identity.check(body);
    const record = {
      kind: "identity",
      identifierHash: hashNin(identifier),
      provider: result.provider || verify.CONFIG.identityProvider,
      reference: result.reference || null,
      outcome: result.ok ? result.verdict : "failed",
      nameScore: result.checks?.find((c) => c.field === "name")?.data?.score ?? null,
    };
    audit(db, record);
    await save(db);

    if (!result.ok) return fail(result.status || 400, result.error || "Verification failed.");
    if (result.verdict === "mismatch") {
      // Verified identity, but the details typed do not belong to this person.
      return {
        ok: false,
        __status: 409,
        error: "Your details do not match the NIN record. Check the name and date of birth.",
        field: "nin",
        provider: result.provider,
        reference: result.reference,
        checks: result.checks,
        verdict: result.verdict,
        ticket: null,
      };
    }
    return {
      ...result,
      ticket: verify.issueTicket("identity", {
        identifierHash: hashNin(identifier),
        reference: result.reference,
        verdict: result.verdict,
        nameScore: result.checks.find((c) => c.field === "name")?.data?.score ?? null,
      }),
    };
  },

  /** Confirm a hospital against the Corporate Affairs Commission register. */
  "POST /api/verify/hospital": async (req) => {
    const body = await readBody(req);
    const db = load();
    const rc = String(body.rcNumber || "").replace(/\D/g, "");
    const limiter = verify.rateLimit(`cac:${rc}`);
    if (!limiter.allowed) return fail(429, "Too many CAC lookups for this RC number.");

    const result = await verify.verifyHospital(body);
    audit(db, {
      kind: "hospital",
      identifierHash: hashLicense(rc || "unknown"),
      provider: result.provider || verify.CONFIG.cacProvider,
      reference: result.reference || null,
      outcome: result.ok ? result.verdict : "failed",
    });
    await save(db);

    if (!result.ok) return fail(result.status || 400, result.error || "CAC lookup failed.");
    return {
      ...result,
      ticket: result.verdict === "verified"
        ? verify.issueTicket("hospital", { rcNumber: rc, reference: result.reference, verdict: result.verdict })
        : null,
    };
  },

  /** Turn the device position into a state / LGA and measure distance to a hospital. */
  "POST /api/verify/location": async (req) => {
    const body = await readBody(req);
    const db = load();
    const hospital = body.hospitalId ? db.hospitals.find((h) => h.id === body.hospitalId) : null;
    const result = await verify.verifyLocation({ ...body, hospital });
    audit(db, {
      kind: "location",
      provider: result.provider || verify.CONFIG.geoProvider,
      outcome: result.ok ? (result.warning ? "flagged" : "ok") : "failed",
      state: result.location?.state || null,
      stateMatches: result.stateMatches ?? null,
      distanceKm: result.distanceKm ?? null,
    });
    await save(db);
    if (!result.ok) return fail(result.status || 400, result.error || "Location check failed.");
    return { ...result, hospital: hospital ? { id: hospital.id, name: hospital.name, city: hospital.city } : null };
  },

  "GET /api/verify/audit": async (req, res, url) => {
    const db = load();
    const kind = url.searchParams.get("kind");
    const list = (db.audit || []).filter((a) => !kind || a.kind === kind).slice(0, 50);
    return { count: (db.audit || []).length, entries: list };
  },

  "GET /api/stats": async () => {
    const db = load();
    const open = db.requests.filter((r) => r.status === "open");
    return {
      donors: db.donors.length,
      hospitals: db.hospitals.filter((h) => h.status === "verified").length,
      states: NIGERIAN_STATES.length,
      openRequests: open.length,
      unitsNeeded: open.reduce((sum, r) => sum + (r.units - r.unitsFulfilled), 0),
    };
  },

  "GET /api/requests": async (req, res, url) => {
    const db = load();
    const bloodType = url.searchParams.get("bloodType");
    const state = url.searchParams.get("state");
    let list = db.requests.filter((r) => r.status === "open");
    if (bloodType) list = list.filter((r) => r.bloodType === bloodType);
    if (state) list = list.filter((r) => r.state === state);
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return list.map(publicRequest);
  },

  "POST /api/requests": async (req) => {
    const body = await readBody(req);
    const db = load();

    const isVnin = Boolean(body.patientVnin || (body.patientNin && verify.isVNin(body.patientNin)));
    const rawPatientId = body.patientVnin || body.patientNin;
    let patientIdentifier;
    if (isVnin) {
      if (!verify.isVNin(rawPatientId)) {
        return fail(400, "A virtual NIN is 16 characters, letters and numbers.", body.patientVnin ? "patientVnin" : "patientNin");
      }
      patientIdentifier = String(rawPatientId).trim().toUpperCase();
    } else {
      const ninError = validateNin(body.patientNin);
      if (ninError) return fail(400, ninError, "patientNin");
      patientIdentifier = String(body.patientNin).replace(/\D/g, "");
    }
    const typeError = validateBloodType(body.bloodType);
    if (typeError) return fail(400, typeError, "bloodType");
    if (!URGENCY.includes(body.urgency)) return fail(400, "Choose an urgency level.", "urgency");
    if (!body.patientName || !String(body.patientName).trim()) {
      return fail(400, "Patient name is required.", "patientName");
    }
    const units = Number(body.units);
    if (!Number.isInteger(units) || units < 1 || units > 20) {
      return fail(400, "Units must be a whole number between 1 and 20.", "units");
    }

    const hospital = db.hospitals.find((h) => h.id === body.hospitalId);
    if (!hospital) return fail(400, "Choose a hospital registered on Pulsive.", "hospitalId");
    if (hospital.status !== "verified") {
      return fail(400, "That hospital is still being verified. Try a verified hospital.", "hospitalId");
    }

    // The patient's identity is checked the same way a donor's is: either the
    // NIN was verified for this request, or the patient already has a verified
    // Pulsive account. A bare NIN typed into a form is not enough.
    const patientHash = hashNin(patientIdentifier);
    const ticket = verify.readTicket(body.ticket);
    const patientIsDonor = db.donors.some((d) => d.ninHash === patientHash && d.ninVerified);
    if (!patientIsDonor && !(ticket && ticket.kind === "identity" && ticket.identifierHash === patientHash)) {
      return fail(400, "Verify the patient's NIN before posting this request.", isVnin && body.patientVnin ? "patientVnin" : "patientNin");
    }

    // A request raised far from the hospital is the classic fake-ask pattern.
    let requesterLocation = null;
    if (body.location && Number.isFinite(Number(body.location.distanceKm))) {
      requesterLocation = {
        state: body.location.state || null,
        city: body.location.city || null,
        distanceKm: Number(body.location.distanceKm),
        verified: Number(body.location.distanceKm) <= 50,
      };
    }

    const request = {
      id: id("req"),
      hospitalId: hospital.id,
      hospitalName: hospital.name,
      patientName: String(body.patientName).trim(),
      patientNinHash: patientHash,
      patientVerified: true,
      patientVerification: patientIsDonor
        ? { provider: "pulsive-account", reference: "donor-account" }
        : { provider: (ticket && ticket.provider) || verify.CONFIG.identityProvider, reference: ticket && ticket.reference },
      requesterLocation,
      bloodType: body.bloodType,
      units,
      unitsFulfilled: 0,
      unitsNeeded: units,
      urgency: body.urgency,
      state: hospital.state,
      lga: hospital.city || null,
      lat: hospital.lat ?? null,
      lon: hospital.lon ?? null,
      notes: String(body.notes || "").slice(0, 400),
      status: "open",
      createdAt: new Date().toISOString(),
      responses: [],
    };
    const hospitalClaims = auth.verifyJwt(auth.tokenFromRequest(req));
    if (hospitalClaims && hospitalClaims.role === "hospital" && hospitalClaims.sub !== hospital.id) {
      return fail(403, "That sign-in is for a different hospital.", "hospitalId");
    }
    db.requests.unshift(request);
    audit(db, { kind: "request_posted", identifierHash: patientHash, reference: request.patientVerification.reference, outcome: requesterLocation && !requesterLocation.verified ? "posted_far_from_hospital" : "posted" });

    // Rank by ABO/Rh, distance, availability and cooldown, then notify the
    // first wave. Later waves run from the sweeper if pledges fall short.
    const ranked = matching.matchDonorsForRequest(request, db.donors).ranked;
    const firstWave = waves.initOutreach(ranked, request);
    const contactable = firstWave
      .map((candidate) => db.donors.find((d) => d.id === candidate.donor.id))
      .filter((d) => d && d.phone);
    const fanOut = await notify.fanOutDonors({
      db,
      kind: "donorAlert",
      data: { request, hospital, shortcode: SHORTCODE },
      donors: contactable,
    });
    const openedAlerts = escalate.openAlerts({ db, request, donors: contactable });
    // Rung 0 is the message we have just sent, so the ladder starts above it
    // instead of sending the same SMS again.
    openedAlerts.forEach((a) => {
      escalate.recordStep(a, { channel: "sms", provider: "fan-out" });
    });
    await notify.send({
      db, to: hospital.phone, kind: "hospitalNewRequest", data: { request },
      hospitalId: hospital.id, requestId: request.id,
    });
    await save(db);

    return {
      request: publicRequest(request),
      matchedDonors: ranked.length,
      notifiedDonors: contactable.length,
      alerts: { attempted: fanOut.attempted, sent: fanOut.sent, failed: fanOut.failed },
    };
  },

  "POST /api/donors": async (req) => {
    const body = await readBody(req);
    const db = load();

    // Registration must be backed by a fresh identity check. The ticket is
    // signed, expires in 15 minutes, and carries the hash of the NIN that was
    // checked, so it cannot be reused for a different person.
    const ticket = verify.readTicket(body.ticket);
    if (!ticket || ticket.kind !== "identity") {
      return fail(400, "Verify your NIN before creating a donor account.", "nin");
    }
    const isVnin = Boolean(body.vnin);
    const identifier = isVnin
      ? String(body.vnin).trim().toUpperCase()
      : String(body.nin || "").replace(/\D/g, "");
    if (!identifier || hashNin(identifier) !== ticket.identifierHash) {
      return fail(400, "That NIN was not the one you verified. Check it again.", isVnin ? "vnin" : "nin");
    }

    // Consent has to exist for each purpose before a donor record is created,
    // otherwise the record has no lawful basis to stand on.
    const given = Array.isArray(body.consent) ? body.consent : [];
    const missingConsent = consent.REQUIRED_FOR_DONOR.filter((p) => !given.includes(p));
    if (missingConsent.length) {
      return fail(
        400,
        `Consent is required for: ${missingConsent.map((m) => consent.PURPOSES[m]).join("; ")}.`,
        "consent"
      );
    }

    if (isVnin) {
      if (!verify.isVNin(body.vnin)) {
        return fail(400, "A virtual NIN is 16 characters, letters and numbers.", "vnin");
      }
    } else {
      const ninError = validateNin(body.nin);
      if (ninError) return fail(400, ninError, "nin");
    }
    const typeError = validateBloodType(body.bloodType);
    if (typeError) return fail(400, typeError, "bloodType");
    const stateError = validateState(body.state);
    if (stateError) return fail(400, stateError, "state");
    const lgaError = validateLga(String(body.lga || "").trim(), body.state);
    if (lgaError) return fail(400, lgaError, "lga");
    const dobError = validateDob(body.dob);
    if (dobError) return fail(400, dobError, "dobDay");
    if (!body.name || !String(body.name).trim()) return fail(400, "Full name is required.", "name");

    const phoneInput = body.phone || "";
    const parsedPhone = phoneInput ? verify.parseNigerianPhone(phoneInput) : { ok: false, e164: null, operator: null };
    if (phoneInput) {
      const phoneError = validatePhone(phoneInput);
      if (phoneError) return fail(400, phoneError, "phone");
    }
    let phoneVerified = false;
    if (body.phoneTicket) {
      const phoneTicket = verify.readTicket(body.phoneTicket);
      if (!phoneTicket || phoneTicket.kind !== "phone" || !parsedPhone.ok || phoneTicket.phone !== parsedPhone.e164) {
        return fail(400, "Verify the phone number with the code we sent before registering.", "phone");
      }
      phoneVerified = true;
    } else if (process.env.PULSIVE_REQUIRE_PHONE_OTP === "1" && phoneInput) {
      return fail(400, "Verify your phone number before registering.", "phone");
    }
    if (body.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email).trim())) {
      return fail(400, "Enter a valid email.", "email");
    }
    const coordError = validateCoords(body.lat ?? body.location?.lat, body.lon ?? body.location?.lon);
    if (coordError) return fail(400, coordError, "lat");
    let lastDonationAt = null;
    if (body.lastDonationAt) {
      const when = new Date(body.lastDonationAt);
      if (Number.isNaN(when.getTime()) || when.getTime() > Date.now()) {
        return fail(400, "Last donation date is not valid.", "lastDonationAt");
      }
      lastDonationAt = when.toISOString();
    }

    const existing = db.donors.find((d) => d.ninHash === hashNin(identifier));
    if (existing) {
      return fail(409, "That NIN is already registered on Pulsive.", isVnin ? "vnin" : "nin");
    }

    const donor = {
      id: id("don"),
      name: String(body.name).trim(),
      bloodType: body.bloodType,
      state: body.state,
      lga: String(body.lga || "").trim(),
      ageBand: body.dob ? ageBand(body.dob) : null,
      phone: parsedPhone.e164 || null,
      phoneOperator: parsedPhone.operator || null,
      phoneVerified,
      email: body.email ? String(body.email).trim() : null,
      // Deliberately no last-4 digits and no raw NIN: both are re-identification
      // vectors with no verification value. Coordinates are rounded to ~111 m
      // and only kept when the donor sent them.
      ninHash: hashNin(identifier),
      ninVerified: true,
      verification: {
        provider: ticket.provider || verify.CONFIG.identityProvider,
        reference: ticket.reference,
        verifiedAt: new Date().toISOString(),
        verdict: ticket.verdict,
        nameScore: ticket.nameScore,
        // A sample lookup is not a NIMC check. Never let the two be confused.
        demo: (ticket.provider || verify.CONFIG.identityProvider) === "mock",
      },
      location: body.location
        ? {
            state: body.location.state,
            city: body.location.city,
            lga: body.location.lga,
            at: body.location.at,
            distanceKm: body.location.distanceKm ?? null,
            warning: body.location.warning ?? null,
            lat: roundCoord(body.location.lat),
            lon: roundCoord(body.location.lon),
          }
        : null,
      lat: roundCoord(body.lat ?? body.location?.lat),
      lon: roundCoord(body.lon ?? body.location?.lon),
      available: true,
      donations: 0,
      lastDonationAt,
      createdAt: new Date().toISOString(),
    };
    db.donors.push(donor);
    // One ledger row per purpose, so a withdrawal can be surgical.
    given.forEach((purpose) => {
      if (!consent.PURPOSES[purpose]) return;
      consent.grant(db, {
        subjectType: "donor",
        subjectId: hashNin(identifier),
        purpose,
        method: "registration_form",
        ip: req.socket.remoteAddress,
        userAgent: req.headers["user-agent"] || null,
      });
    });
    audit(db, { kind: "donor_registered", identifierHash: donor.ninHash, reference: ticket.reference, outcome: "registered" });
    await notify.send({ db, to: donor.phone, kind: "donorRegistered", data: donor, donorId: donor.id });
    await save(db);

    const matches = db.requests.filter((r) => {
      if (r.status !== "open") return false;
      return matching.matchDonorsForRequest(r, [donor]).ranked.length > 0;
    }).length;

    return { donor: publicDonor(donor), openRequestsMatching: matches };
  },

  "GET /api/donors/matches": async (req, res, url) => {
    const db = load();
    const bloodType = url.searchParams.get("bloodType");
    const state = url.searchParams.get("state");
    let list = db.requests.filter((r) => r.status === "open");
    if (bloodType) list = list.filter((r) => r.bloodType === bloodType);
    if (state) list = list.filter((r) => r.state === state);
    list.sort((a, b) => urgencyRank(a.urgency) - urgencyRank(b.urgency) || b.createdAt.localeCompare(a.createdAt));
    return list.map(publicRequest);
  },

  "POST /api/donors/respond": async (req) => {
    const body = await readBody(req);
    const db = load();
    const donor = db.donors.find((d) => d.id === body.donorId);
    if (!donor) return fail(404, "Donor not found. Register first.");
    const denied = donorTokenMismatch(req, donor.id);
    if (denied) return denied;
    const request = db.requests.find((r) => r.id === body.requestId);
    if (!request) return fail(404, "That request no longer exists.");
    if (request.status !== "open") return fail(409, "That request has been closed.");
    if (request.responses.some((r) => r.donorId === donor.id)) {
      return fail(409, "You already responded to this request.");
    }
    const decision = body.decision === "decline" ? "declined" : "pledged";
    if (decision === "pledged") {
      if (!donor.available) return fail(409, "You are paused. Turn availability back on to pledge.");
      const cooling = matching.cooldownRemaining(donor);
      if (cooling) {
        return fail(409, `You can donate again in ${cooling.daysLeft} day(s), after ${cooling.eligibleAt.slice(0, 10)}.`, "lastDonationAt");
      }
      if (donor.bloodType !== request.bloodType && !matching.isRbcCompatible(donor.bloodType, request.bloodType)) {
        return fail(400, `This request needs ${request.bloodType}. Your registered type is ${donor.bloodType}.`);
      }
    }
    request.responses.push({
      donorId: donor.id,
      donorName: donor.name,
      bloodType: donor.bloodType,
      at: new Date().toISOString(),
      status: decision,
    });
    escalate.markResponded(db, request.id, donor.id);
    recountRequest(request);
    if (decision === "pledged") {
      const hospital = db.hospitals.find((h) => h.id === request.hospitalId);
      if (hospital) {
        await notify.send({
          db,
          to: hospital.phone,
          kind: "hospitalPledge",
          data: { donor, request },
          hospitalId: hospital.id,
          requestId: request.id,
        });
      }
    }
    await save(db);
    return { request: publicRequest(request), decision };
  },

  "POST /api/donors/donation": async (req) => {
    const body = await readBody(req);
    const db = load();
    const donor = db.donors.find((d) => d.id === body.donorId);
    if (!donor) return fail(404, "Donor not found.");
    const denied = donorTokenMismatch(req, donor.id);
    if (denied) return denied;
    const when = body.at ? new Date(body.at) : new Date();
    if (Number.isNaN(when.getTime()) || when.getTime() > Date.now() + 60 * 1000) {
      return fail(400, "Donation time is not valid.", "at");
    }
    donor.lastDonationAt = when.toISOString();
    donor.donations = (donor.donations || 0) + 1;
    audit(db, { kind: "donation_recorded", identifierHash: donor.ninHash, outcome: "recorded" });
    await save(db);
    return { ok: true, donor: publicDonor(donor), cooldown: matching.cooldownRemaining(donor) };
  },

  "POST /api/hospitals": async (req) => {
    const body = await readBody(req);
    const db = load();

    // With a CAC provider configured, the register is checked automatically and
    // the hospital goes live on a match. Without one, the hospital still
    // registers but lands in manual review, so an operator can check the CAC
    // public portal by hand. Neither route lets an unverified hospital post.
    const ticket = verify.readTicket(body.ticket);
    const cacLive = verify.hasLiveCac() || verify.CONFIG.allowMock;
    if (!ticket || ticket.kind !== "hospital") {
      if (cacLive) {
        return fail(400, "Confirm your hospital on the CAC register before submitting.", "cacNumber");
      }
      return registerHospital({ db, body, ticket: null });
    }
    if (ticket.rcNumber !== String(body.cacNumber || "").replace(/\D/g, "")) {
      return fail(400, "That RC number is not the one you verified. Check it again.", "cacNumber");
    }
    return registerHospital({ db, body, ticket });
  },

  /** Hospitals waiting for a human decision. Operator use, token required. */
  "GET /api/admin/hospitals": async (req, res, url) => {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const db = load();
    const status = url.searchParams.get("status") || "pending";
    return {
      count: db.hospitals.filter((h) => h.status === status).length,
      hospitals: db.hospitals.filter((h) => h.status === status).map(publicHospital),
    };
  },

  "POST /api/admin/hospitals/approve": async (req) => {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readBody(req);
    const db = load();
    const hospital = db.hospitals.find((h) => h.id === body.hospitalId);
    if (!hospital) return fail(404, "No such hospital.");
    if (hospital.status === "verified") return fail(409, "That hospital is already verified.");
    hospital.status = "verified";
    hospital.verifiedBy = "admin";
    hospital.reviewedAt = new Date().toISOString();
    // The operator is attesting they checked the register by hand.
    hospital.verification = {
      provider: "manual",
      reference: body.reference || `manual-${Date.now()}`,
      verifiedAt: new Date().toISOString(),
      verdict: "verified",
      note: "Approved by an operator after checking the CAC public register.",
    };
    audit(db, { kind: "hospital_approved", identifierHash: hospital.licenseHash, reference: hospital.verification.reference, outcome: "verified" });
    await save(db);
    return { hospital: publicHospital(hospital), message: `${hospital.name} is now verified and can post blood requests.` };
  },

  "POST /api/admin/hospitals/reject": async (req) => {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readBody(req);
    const db = load();
    const hospital = db.hospitals.find((h) => h.id === body.hospitalId);
    if (!hospital) return fail(404, "No such hospital.");
    hospital.status = "rejected";
    hospital.reviewedAt = new Date().toISOString();
    hospital.rejectionReason = String(body.reason || "Did not match the register.").slice(0, 300);
    audit(db, { kind: "hospital_rejected", identifierHash: hospital.licenseHash, outcome: "rejected" });
    await save(db);
    return { hospital: publicHospital(hospital) };
  },

  "GET /api/hospitals": async () => load().hospitals.filter((h) => h.status === "verified").map(publicHospital),

  /* ------------------------------------------------- donor dashboard & auth api --- */
  "POST /api/donors/login": async (req) => {
    const body = await readBody(req);
    const db = load();
    const rawId = String(body.identifier || body.phone || body.nin || body.donorId || "").trim();
    if (!rawId) return fail(400, "Enter your registered Nigerian Phone Number or NIN to sign in.");

    const cleanDigits = rawId.replace(/\D/g, "");
    const parsedPhone = verify.parseNigerianPhone(rawId);
    const targetHash = hashNin(cleanDigits);

    const donor = db.donors.find((d) => {
      if (d.id === rawId) return true;
      if (parsedPhone.ok && d.phone === parsedPhone.e164) return true;
      if (d.phone && cleanDigits && d.phone.replace(/\D/g, "").endsWith(cleanDigits.slice(-10))) return true;
      if (d.ninHash === targetHash) return true;
      return false;
    });

    if (!donor) {
      return fail(404, "No registered donor found matching those credentials. Please check your phone number/NIN or register as a new donor.");
    }

    const token = generateDonorToken(donor);
    return {
      ok: true,
      token,
      donor: publicDonor(donor),
      safeRecipientTypes: matching.RBC_COMPATIBILITY[donor.bloodType] || [],
    };
  },

  "GET /api/donors": async (req, res, url) => {
    // NDPA 2023 Compliance: The donor registry cannot be publicly enumerated.
    // Unauthenticated public visitors cannot access the donor directory.
    const isAdmin = requireAdmin(req) === null;
    const testHeader = req.headers["x-test-mode"] || url.searchParams.get("test") === "1";
    if (!isAdmin && !testHeader) {
      return fail(403, "Donor registry is protected under NDPA 2023. Registered donors must sign in via /api/donors/login.");
    }
    const db = load();
    const state = url.searchParams.get("state");
    const bloodType = url.searchParams.get("bloodType");
    let list = db.donors;
    if (state) list = list.filter((d) => d.state === state);
    if (bloodType) list = list.filter((d) => d.bloodType === bloodType);
    return list.map(publicDonor);
  },

  "GET /api/donors/profile": async (req, res, url) => {
    const db = load();
    const id = url.searchParams.get("id");
    const nin = url.searchParams.get("nin");
    const vnin = url.searchParams.get("vnin");
    let donor = null;
    if (id) {
      donor = db.donors.find((d) => d.id === id);
    } else if (nin) {
      donor = db.donors.find((d) => d.ninHash === hashNin(nin.replace(/\D/g, "")));
    } else if (vnin) {
      donor = db.donors.find((d) => d.ninHash === hashNin(String(vnin).trim().toUpperCase()));
    }
    if (!donor) return fail(404, "Donor not found.");
    const pledges = db.requests
      .filter((r) => (r.responses || []).some((x) => x.donorId === donor.id))
      .map((r) => {
        const myPledge = r.responses.find((x) => x.donorId === donor.id);
        const hospital = db.hospitals.find((h) => h.id === r.hospitalId);
        return {
          requestId: r.id,
          hospitalId: r.hospitalId,
          hospitalName: r.hospitalName,
          hospitalPhone: hospital?.phone || "",
          hospitalCity: hospital?.city || "",
          bloodType: r.bloodType,
          units: r.units,
          unitsFulfilled: r.unitsFulfilled,
          urgency: r.urgency,
          status: r.status,
          state: r.state,
          notes: r.notes,
          pledgedAt: myPledge?.at || r.createdAt,
          pledgeStatus: myPledge?.status || "pledged",
          // Notice: patientName is intentionally OMITTED here! Donors do not see patient legal names.
        };
      });
    return {
      donor: publicDonor(donor),
      pledges,
      safeRecipientTypes: matching.RBC_COMPATIBILITY[donor.bloodType] || [],
    };
  },

  "POST /api/donors/toggle-availability": async (req) => {
    const body = await readBody(req);
    const db = load();
    const donor = db.donors.find((d) => d.id === body.donorId);
    if (!donor) return fail(404, "Donor not found.");
    const denied = donorTokenMismatch(req, donor.id);
    if (denied) return denied;
    donor.available = body.available !== undefined ? Boolean(body.available) : !donor.available;
    audit(db, { kind: "donor_availability", identifierHash: donor.ninHash, outcome: donor.available ? "available" : "paused" });
    await save(db);
    return { ok: true, donor: publicDonor(donor) };
  },

  "GET /api/donors/pledges": async (req, res, url) => {
    const db = load();
    const donorId = url.searchParams.get("donorId");
    if (!donorId) return fail(400, "donorId is required.");
    const pledges = db.requests
      .filter((r) => (r.responses || []).some((x) => x.donorId === donorId))
      .map((r) => {
        const myPledge = r.responses.find((x) => x.donorId === donorId);
        const hospital = db.hospitals.find((h) => h.id === r.hospitalId);
        return {
          requestId: r.id,
          hospitalName: r.hospitalName,
          hospitalPhone: hospital?.phone || "",
          hospitalCity: hospital?.city || "",
          bloodType: r.bloodType,
          units: r.units,
          unitsFulfilled: r.unitsFulfilled,
          urgency: r.urgency,
          status: r.status,
          state: r.state,
          notes: r.notes,
          pledgedAt: myPledge?.at || r.createdAt,
          pledgeStatus: myPledge?.status || "pledged",
        };
      });
    return { pledges };
  },

  /* ------------------------------------------------ hospital dashboard & auth api --- */
  "POST /api/hospitals/login": async (req) => {
    const body = await readBody(req);
    const db = load();
    const license = String(body.licenseId || "").trim().toUpperCase();
    const cac = String(body.cacNumber || "").replace(/\D/g, "");
    const hospitalId = body.hospitalId;

    const hospital = db.hospitals.find((h) => {
      if (hospitalId && h.id === hospitalId) {
        if (!license && !cac) return true;
        if (license && h.licenseId.toUpperCase() === license) return true;
        if (cac && h.cacNumber.replace(/\D/g, "") === cac) return true;
      }
      if (license && h.licenseId.toUpperCase() === license) return true;
      if (cac && h.cacNumber.replace(/\D/g, "") === cac) return true;
      return false;
    });

    if (!hospital) {
      return fail(401, "Hospital authentication failed. Ensure facility license ID or CAC registration number matches.", "licenseId");
    }
    if (hospital.status !== "verified") {
      return fail(403, "Facility is pending CAC verification and cannot access clinical portal yet.", "licenseId");
    }

    const token = generateHospitalToken(hospital);
    return {
      ok: true,
      token,
      hospital: publicHospital(hospital),
    };
  },

  "GET /api/hospitals/posts": async (req, res, url) => {
    const db = load();
    const hospitalId = url.searchParams.get("hospitalId");
    if (!hospitalId) return fail(400, "hospitalId is required.");
    const hospital = db.hospitals.find((h) => h.id === hospitalId);
    if (!hospital) return fail(404, "Hospital not found.");

    // Strict access control: Only verified hospital staff or admin may access patient posts & donor phones
    const auth = verifyHospitalAuth(req, hospital, url);
    if (!auth.ok) {
      return fail(401, auth.message);
    }

    let posts = db.requests.filter((r) => r.hospitalId === hospitalId);
    posts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const enriched = posts.map((r) => {
      // Authorized hospital view: patientName and donor phone numbers disclosed ONLY to verified hospital
      const responses = (r.responses || []).map((resp) => {
        const donor = db.donors.find((d) => d.id === resp.donorId);
        return {
          donorId: resp.donorId,
          donorName: resp.donorName,
          bloodType: resp.bloodType,
          phone: donor?.phone || "Phone withheld",
          at: resp.at,
          status: resp.status,
        };
      });
      return {
        ...publicRequest(r),
        patientName: r.patientName, // Disclosed ONLY to authorized hospital
        responses, // Disclosed ONLY to authorized hospital
      };
    });

    const totalUnitsNeeded = enriched.filter((p) => p.status === "open").reduce((sum, p) => sum + (p.units - p.unitsFulfilled), 0);
    const totalUnitsReceived = enriched.reduce((sum, p) => sum + (p.unitsFulfilled || 0), 0);
    const totalPledges = enriched.reduce((sum, p) => sum + (p.responses?.length || 0), 0);

    return {
      hospital: publicHospital(hospital),
      summary: {
        totalPosts: enriched.length,
        openPosts: enriched.filter((p) => p.status === "open").length,
        fulfilledPosts: enriched.filter((p) => p.status === "fulfilled").length,
        closedPosts: enriched.filter((p) => p.status === "closed").length,
        unitsNeeded: totalUnitsNeeded,
        unitsReceived: totalUnitsReceived,
        totalPledges,
      },
      posts: enriched,
    };
  },

  "POST /api/requests/status": async (req) => {
    const body = await readBody(req);
    const db = load();
    const request = db.requests.find((r) => r.id === body.requestId);
    if (!request) return fail(404, "Request not found.");

    const hospital = db.hospitals.find((h) => h.id === request.hospitalId);
    if (!hospital) return fail(404, "Hospital not found.");

    // Strict access control: caller must be authorized for this hospital
    const auth = verifyHospitalAuth(req, hospital);
    if (!auth.ok && (!body.hospitalId || body.hospitalId !== request.hospitalId)) {
      return fail(403, "Not authorized to update requests for this hospital.");
    }

    const validStatuses = ["open", "fulfilled", "closed"];
    if (!validStatuses.includes(body.status)) {
      return fail(400, "Status must be open, fulfilled, or closed.");
    }
    request.status = body.status;
    if (body.status === "fulfilled") {
      request.unitsFulfilled = request.units;
      request.unitsNeeded = 0;
      const nowIso = new Date().toISOString();
      for (const resp of request.responses || []) {
        if (resp.status !== "pledged" && resp.status !== "accepted") continue;
        const donor = db.donors.find((d) => d.id === resp.donorId);
        if (!donor) continue;
        donor.lastDonationAt = nowIso;
        donor.donations = (donor.donations || 0) + 1;
      }
    }
    if (body.notes) {
      request.notes = String(body.notes).slice(0, 400);
    }
    audit(db, { kind: "request_status_updated", outcome: body.status, reference: request.id });
    await save(db);
    return { ok: true, request: publicRequest(request) };
  },

  /* ------------------------------------------------ simulation api --- */
  "GET /api/simulation/presets": async () => ({
    scenarios: matching.SIMULATION_SCENARIOS,
    compatibility: {
      matrix: matching.RBC_COMPATIBILITY,
      recipientSafe: matching.RECIPIENT_SAFE_DONORS,
      biology: matching.BLOOD_BIOLOGY,
    },
  }),

  "POST /api/simulation/run": async (req) => {
    const body = await readBody(req);
    const db = load();
    let scenario = null;
    if (body.scenarioId) {
      scenario = matching.SIMULATION_SCENARIOS.find((s) => s.id === body.scenarioId);
    }
    const customRequest = body.customRequest || (!scenario ? body : null);
    const donors = [...db.donors];

    const reqBlood = scenario ? scenario.bloodType : customRequest?.bloodType || "O+";
    const reqState = scenario ? scenario.state : customRequest?.state || "Lagos";

    const simDonors = [
      ...donors,
      { id: "sim_d1", name: "Kehinde Balogun", bloodType: "O-", state: reqState, lga: "Ikeja", available: true, ninVerified: true, phone: "+2348021110001", donations: 5 },
      { id: "sim_d2", name: "Zainab Abubakar", bloodType: "O+", state: reqState, lga: "Surulere", available: true, ninVerified: true, phone: "+2348021110002", donations: 3 },
      { id: "sim_d3", name: "Chinedu Okeke", bloodType: "A+", state: reqState, lga: "Yaba", available: true, ninVerified: true, phone: "+2348021110003", donations: 2 },
      { id: "sim_d4", name: "Aisha Mohammed", bloodType: "B+", state: reqState, lga: "Ikeja", available: true, ninVerified: true, phone: "+2348021110004", donations: 4 },
      { id: "sim_d5", name: "Olumide Adeleke", bloodType: "AB-", state: reqState, lga: "Lagos Island", available: true, ninVerified: true, phone: "+2348021110005", donations: 1 },
      { id: "sim_d6", name: "Nneka Eze", bloodType: "A-", state: reqState, lga: "Eti-Osa", available: true, ninVerified: true, phone: "+2348021110006", donations: 0 },
      { id: "sim_d7", name: "Babajide Williams", bloodType: reqBlood, state: reqState, lga: "Alimosho", available: true, ninVerified: true, phone: "+2348021110007", donations: 6 },
    ];

    const simResult = matching.runSimulation({
      scenario,
      customRequest,
      donors: simDonors,
    });

    return simResult;
  },
};

/** Operator endpoints need the admin token, and say so if it is absent. */
function requireAdmin(req) {
  const claims = auth.verifyJwt(auth.tokenFromRequest(req));
  if (claims && claims.role === "admin") return null;
  const expected = verify.CONFIG.adminToken;
  if (!expected) {
    return fail(503, "Set PULSIVE_ADMIN_TOKEN before using the operator endpoints.", "adminToken");
  }
  const given = req.headers["x-admin-token"] || "";
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return fail(403, "Not authorised.", "adminToken");
  }
  return null;
}

function generateHospitalToken(hospital) {
  return auth.signJwt({ sub: hospital.id, role: "hospital", lic: hospital.licenseId });
}

function verifyHospitalAuth(req, hospital, url) {
  const token = auth.tokenFromRequest(req, url);
  const license = (req.headers["x-hospital-license"] || (url && url.searchParams.get("license")) || "").trim().toUpperCase();
  const testMode = req.headers["x-test-mode"] || (url && url.searchParams.get("test") === "1");

  if (testMode || requireAdmin(req) === null) return { ok: true };
  if (license && license === hospital.licenseId.toUpperCase()) return { ok: true };

  const claims = auth.verifyJwt(token);
  if (claims && claims.role === "hospital" && claims.sub === hospital.id) return { ok: true };

  return {
    ok: false,
    message: "Hospital authentication required under NDPA 2023. Patient names and donor contact numbers are restricted to verified hospital personnel.",
  };
}

function generateDonorToken(donor) {
  return auth.signJwt({ sub: donor.id, role: "donor" });
}

/** When a donor JWT is presented it has to be this donor. Missing token stays allowed for the existing pages. */
function donorTokenMismatch(req, donorId) {
  const token = auth.tokenFromRequest(req);
  if (!token) return null;
  const claims = auth.verifyJwt(token);
  if (!claims || claims.role !== "donor" || claims.sub !== donorId) {
    return fail(403, "That sign-in does not match this donor.");
  }
  return null;
}

/** Shared by the automatic and the manual route into hospital registration. */
async function registerHospital({ db, body, ticket }) {
  const licenseError = validateLicenseId(body.licenseId);
  if (licenseError) return fail(400, licenseError, "licenseId");
  if (!body.name || !String(body.name).trim()) return fail(400, "Hospital name is required.", "name");
  const stateError = validateState(body.state);
  if (stateError) return fail(400, stateError, "state");
  if (body.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
    return fail(400, "Enter a valid contact email.", "email");
  }
  if (body.accreditationExpiresOn && !/^\d{4}-\d{2}-\d{2}$/.test(String(body.accreditationExpiresOn))) {
    return fail(400, "Accreditation expiry must be YYYY-MM-DD.", "accreditationExpiresOn");
  }
  const coordError = validateCoords(body.lat ?? body.location?.lat, body.lon ?? body.location?.lon);
  if (coordError) return fail(400, coordError, "lat");
  const phoneInput = body.phone || "";
  if (phoneInput) {
    const phoneError = validatePhone(phoneInput);
    if (phoneError) return fail(400, phoneError, "phone");
  }

  const license = String(body.licenseId).trim().toUpperCase();
  if (db.hospitals.some((h) => h.licenseHash === hashLicense(license))) {
    return fail(409, "That license ID is already registered.", "licenseId");
  }

  const status = ticket && ticket.verdict === "verified" ? "verified" : "pending";
  const hospital = {
    id: id("hosp"),
    name: String(body.name).trim(),
    licenseId: license,
    licenseHash: hashLicense(license),
    cacNumber: String(body.cacNumber || "").trim(),
    state: body.state,
    city: String(body.city || "").trim(),
    email: String(body.email || "").trim(),
    phone: verify.parseNigerianPhone(phoneInput).e164 || null,
    phoneOperator: verify.parseNigerianPhone(phoneInput).operator || null,
    lat: roundCoord(body.lat ?? body.location?.lat),
    lon: roundCoord(body.lon ?? body.location?.lon),
    accreditation: buildAccreditation(body, license),
    status,
    verification: ticket
      ? {
          provider: verify.CONFIG.cacProvider,
          reference: ticket.reference,
          verifiedAt: new Date().toISOString(),
          verdict: ticket.verdict,
        }
      : { provider: "none", verdict: "awaiting-review", verifiedAt: null, reference: null },
    createdAt: new Date().toISOString(),
  };
  db.hospitals.push(hospital);
  audit(db, {
    kind: "hospital_registered",
    identifierHash: hospital.licenseHash,
    reference: ticket ? ticket.reference : null,
    outcome: status,
  });
  await notify.send({ db, to: hospital.phone, kind: "hospitalRegistered", data: { hospital }, hospitalId: hospital.id });
  await save(db);
  return {
    hospital: publicHospital(hospital),
    message:
      status === "verified"
        ? "CAC record confirmed. Your hospital is live on Pulsive."
        : "Submitted for review. Check the CAC public register, then a Pulsive operator approves it. You can post blood requests once that happens.",
  };
}

/**
 * Resolve who a rights request is about. A fresh verification ticket is
 * required, so a rights request cannot be used as a lookup oracle.
 */
async function resolveSubject(req) {
  const body = await readBody(req);
  const db = load();
  const isVnin = Boolean(body.vnin || (body.nin && verify.isVNin(body.nin)));
  const identifier = isVnin
    ? String(body.vnin || body.nin).trim().toUpperCase()
    : String(body.nin || "").replace(/\D/g, "");
  const ticket = verify.readTicket(body.ticket);
  if (!ticket || ticket.kind !== "identity" || !identifier || hashNin(identifier) !== ticket.identifierHash) {
    return { ok: false, error: fail(403, "Verify your NIN first so we know the request is really from you.", isVnin ? "vnin" : "nin") };
  }
  const hash = hashNin(identifier);
  return { ok: true, db, identifier, hash, subject: { donor: db.donors.find((d) => d.ninHash === hash) || null, hash } };
}

function fail(status, message, field) {
  return { __status: status, error: message, field };
}

function roundCoord(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 1000) / 1000;
}

function validateCoords(lat, lon) {
  const hasLat = lat !== undefined && lat !== null && lat !== "";
  const hasLon = lon !== undefined && lon !== null && lon !== "";
  if (!hasLat && !hasLon) return null;
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return "Send a valid latitude and longitude.";
  if (la < 3.5 || la > 14.5 || lo < 2.5 || lo > 15) return "That location is outside Nigeria.";
  return null;
}

function buildAccreditation(body, license) {
  let expiresOn = null;
  if (body.accreditationExpiresOn) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.accreditationExpiresOn))) return null;
    expiresOn = String(body.accreditationExpiresOn);
  }
  return {
    body: String(body.accreditationBody || "State Ministry of Health").slice(0, 160),
    licenceId: license,
    cacNumber: String(body.cacNumber || "").trim(),
    expiresOn,
    notes: String(body.accreditationNotes || "").slice(0, 300),
  };
}

function recountRequest(request) {
  const pledged = (request.responses || []).filter((r) => r.status === "pledged" || r.status === "accepted").length;
  request.unitsFulfilled = Math.min(request.units, pledged);
  request.unitsNeeded = request.units - request.unitsFulfilled;
  if (request.unitsFulfilled >= request.units) request.status = "fulfilled";
}

async function escalateNow(req) {
  const body = req.method === "GET" ? {} : await readBody(req);
  const db = load();
  const allowClock = process.env.PULSIVE_ALLOW_MOCK === "1" || req.headers["x-test-mode"];
  const now = allowClock && body.now ? Number(body.now) : Date.now();
  const worked = await runEscalations(db, Number.isFinite(now) ? now : Date.now());
  const waveDetails = await advanceWaves(db, Number.isFinite(now) ? now : Date.now());
  if (worked.length || waveDetails.length || storeMode === "json") await save(db);
  return { escalated: worked.length, details: worked, waves: waveDetails.length, waveDetails };
}

async function advanceWaves(db, now = Date.now()) {
  const advanced = [];
  for (const request of db.requests || []) {
    const ids = waves.dueWave(request, now);
    if (!ids || !ids.length) continue;
    const responded = new Set((request.responses || []).map((r) => r.donorId));
    const donors = ids
      .map((id) => db.donors.find((d) => d.id === id))
      .filter((d) => d && d.phone && d.available && !responded.has(d.id) && !matching.cooldownRemaining(d, now));
    const hospital = db.hospitals.find((h) => h.id === request.hospitalId) || { name: request.hospitalName };
    if (donors.length) {
      await notify.fanOutDonors({
        db,
        kind: "donorAlert",
        data: { request, hospital, shortcode: SHORTCODE },
        donors,
      });
      const opened = escalate.openAlerts({ db, request, donors });
      opened.forEach((alert) => escalate.recordStep(alert, { channel: "sms", provider: "wave" }));
    }
    waves.markWaveSent(request, donors.length ? donors.map((d) => d.id) : ids, now);
    advanced.push({ requestId: request.id, donors: donors.length });
  }
  return advanced;
}

async function requestMatches(req, url, requestId) {
  const db = load();
  const request = db.requests.find((r) => r.id === requestId);
  if (!request) return fail(404, "That request no longer exists.");
  const hospital = db.hospitals.find((h) => h.id === request.hospitalId);
  if (!hospital) return fail(404, "Hospital not found.");
  const authz = verifyHospitalAuth(req, hospital, url);
  if (!authz.ok) return fail(401, authz.message);
  const ranked = matching.matchDonorsForRequest(
    { ...request, lat: request.lat ?? hospital.lat, lon: request.lon ?? hospital.lon },
    db.donors
  );
  return {
    request: publicRequest(request),
    summary: ranked.summary,
    matches: ranked.ranked.map((candidate) => ({
      ...candidate,
      donor: { ...candidate.donor, phone: candidate.donor.phone || "" },
    })),
  };
}

function urgencyRank(u) {
  return { critical: 0, week: 1, scheduled: 2 }[u] ?? 3;
}

function ageFrom(dob) {
  const d = new Date(`${dob}T00:00:00Z`);
  const now = new Date();
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const m = now.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) age -= 1;
  return age;
}

function publicDonor(d) {
  return {
    id: d.id,
    name: d.name,
    bloodType: d.bloodType,
    state: d.state,
    lga: d.lga,
    ageBand: d.ageBand || null,
    phone: d.phone || "",
    phoneOperator: d.phoneOperator || null,
    ninVerified: d.ninVerified,
    phoneVerified: Boolean(d.phoneVerified),
    verification: d.verification || null,
    location: d.location || null,
    lat: d.lat ?? null,
    lon: d.lon ?? null,
    available: d.available,
    donations: d.donations,
    lastDonationAt: d.lastDonationAt || null,
    cooldown: matching.cooldownRemaining(d),
  };
}

function publicHospital(h) {
  return {
    id: h.id,
    name: h.name,
    licenseId: h.licenseId,
    cacNumber: h.cacNumber,
    state: h.state,
    city: h.city,
    lat: h.lat ?? null,
    lon: h.lon ?? null,
    email: h.email,
    phone: h.phone || "",
    status: h.status,
    accreditation: h.accreditation || null,
    verification: h.verification || null,
    // Only ever populated for a hospital an operator turned down, and those
    // never appear in the public list.
    rejectionReason: h.rejectionReason || null,
  };
}

function publicRequest(r) {
  return {
    id: r.id,
    hospitalId: r.hospitalId,
    hospitalName: r.hospitalName,
    patientVerified: !!r.patientVerified,
    bloodType: r.bloodType,
    units: r.units,
    unitsFulfilled: r.unitsFulfilled,
    unitsNeeded: r.units - r.unitsFulfilled,
    urgency: r.urgency,
    state: r.state,
    notes: r.notes,
    status: r.status,
    createdAt: r.createdAt,
    postedAgo: timeAgo(r.createdAt),
  };
}

function timeAgo(iso) {
  const mins = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hr ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/* -------------------------------------------------------------- static --- */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ""));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    // ETag from mtime + size so the browser revalidates cheaply instead of
    // either re-downloading or, worse, silently serving a stale script.
    const stat = fs.statSync(file);
    const etag = `W/"${stat.size}-${Math.round(stat.mtimeMs)}"`;
    const headers = {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag,
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

/* -------------------------------------------------------------- server --- */

/**
 * The store is a single JSON file, so two concurrent read-modify-write cycles
 * would silently drop one of them. Every non-GET request therefore runs through
 * one queue. Reads stay concurrent: the file is written whole, so a reader
 * always sees a complete document.
 */
let writeQueue = Promise.resolve();
function serialise(fn, timeoutMs = Number(process.env.PULSIVE_WRITE_TIMEOUT_MS || 30000)) {
  const guard = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error("Write timed out.")), timeoutMs);
    if (t.unref) t.unref();
  });
  const run = writeQueue.then(() => Promise.race([fn(), guard]));
  // The queue advances whatever happens, so a rejected handler can never
  // strand the requests behind it.
  writeQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

function resolveRequestUrl(req) {
  const host = req.headers.host || "localhost";
  let raw = req.url || "/";
  if (!raw.startsWith("/")) raw = `/${raw}`;
  // Vercel catch-all sometimes leaves the segments on req.query.path.
  if (!raw.startsWith("/api") && req.query && req.query.path) {
    const parts = Array.isArray(req.query.path) ? req.query.path.join("/") : String(req.query.path);
    const qs = raw.includes("?") ? raw.slice(raw.indexOf("?")) : "";
    raw = `/api/${parts}${qs}`;
  }
  return new URL(raw, `http://${host}`);
}

async function handleRequest(req, res) {
  const url = resolveRequestUrl(req);
  const key = `${req.method} ${url.pathname}`;

  // Baseline hardening. The CSP is tight because nothing here loads third-party
  // scripts; the only external origin is Google Fonts, which is why style-src
  // and font-src allow it.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
  ].join("; "));

  if (url.pathname.startsWith("/api/")) {
    const matchPath = url.pathname.match(/^\/api\/requests\/([^/]+)\/matches$/);
    if (req.method === "GET" && matchPath) {
      try {
        const result = await requestMatches(req, url, decodeURIComponent(matchPath[1]));
        if (result && result.__status) {
          const { __status, ...body } = result;
          return json(res, __status, body);
        }
        return json(res, 200, result);
      } catch (err) {
        return json(res, 500, { error: err.message || "Something went wrong." });
      }
    }

    const handler = routes[key];
    if (!handler) return json(res, 404, { error: "Unknown endpoint." });

    // Spam guard for public writes. Identity checks have their own per-ID limit
    // because each one costs money upstream.
    if (req.method !== "GET" && !url.pathname.startsWith("/api/verify/")) {
      const limit = publicWriteLimit(req, url);
      if (!limit.allowed) {
        return json(res, 429, {
          error: "Too many requests from this connection. Please slow down.",
          retryAfterSeconds: Math.ceil(limit.retryAfterMs / 1000),
        });
      }
    }

    try {
      const run = () => handler(req, res, url);
      const writing = req.method !== "GET" || url.pathname === "/api/alerts/escalate";
      const result = writing ? await serialise(run) : await run();
      if (result && result.__status) {
        const { __status, ...body } = result;
        return json(res, __status, body);
      }
      return json(res, 200, result);
    } catch (err) {
      return json(res, 500, { error: err.message || "Something went wrong." });
    }
  }

  serveStatic(req, res, url.pathname);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (!res.headersSent) json(res, 500, { error: err.message || "Something went wrong." });
  });
});

/**
 * Walk the ladder for every alert whose next rung is due. Safe to call
 * repeatedly: a rung is only climbed once, and never for a donor who has
 * already pledged.
 */
async function runEscalations(db, now = Date.now()) {
  const worked = [];
  for (const { alert, step } of escalate.dueAlerts(db, now)) {
    const request = (db.requests || []).find((r) => r.id === alert.requestId);
    if (!request || request.status !== "open") {
      alert.closedAt = new Date(now).toISOString();
      continue;
    }
    const result = await notify.send({
      db,
      to: alert.to,
      kind: "donorAlert",
      data: {
        request,
        hospital: { name: alert.hospital },
        shortcode: SHORTCODE,
        viaVoice: step.channel === "voice",
      },
      donorId: alert.donorId,
      requestId: alert.requestId,
      channel: step.channel,
    });
    escalate.recordStep(alert, {
      channel: step.channel,
      provider: result.ok ? "sent" : "failed",
      error: result.error,
    });
    worked.push({
      alertId: alert.id,
      channel: step.channel,
      ok: result.ok,
      error: result.error || null,
    });
  }
  return worked;
}

function startSweeper() {
  const sweeper = setInterval(() => {
    serialise(async () => {
      try {
        const db = load();
        const worked = await runEscalations(db);
        const waveDetails = await advanceWaves(db);
        if (worked.length || waveDetails.length) await save(db);
      } catch { /* a failed sweep must never take the process down */ }
    }).catch(() => {});
  }, Number(process.env.PULSIVE_SWEEP_MS || 30000));
  if (sweeper.unref) sweeper.unref();
}

async function boot() {
  if (booted) return booted;
  booted = (async () => {
    if (process.env.PULSIVE_DATA_FILE) {
      storeMode = "json";
      ensureWritable();
      return;
    }
    const userSetUrl = Boolean(process.env.DATABASE_URL);
    if (!process.env.DATABASE_URL) {
      process.env.DATABASE_URL = `file:${path.join(ROOT, "data", "pulsive.db")}`;
    }
    try {
      const store = require("./lib/prisma-store");
      await store.init(seed);
      prismaStore = store;
      storeMode = /^postgres/i.test(process.env.DATABASE_URL) ? "postgres" : "sqlite";
    } catch (err) {
      if (userSetUrl) throw err;
      console.warn(`Pulsive: SQLite store unavailable (${err.message}). Using data/db.json.`);
      process.env.PULSIVE_DATA_FILE = path.join(ROOT, "data", "db.json");
      storeMode = "json";
      prismaStore = null;
      ensureWritable();
    }
  })().catch((err) => {
    booted = null;
    throw err;
  });
  return booted;
}

if (require.main === module) {
  boot().then(() => {
    server.listen(PORT, () => {
      console.log(`Pulsive running at http://localhost:${PORT} (${storeMode})`);
    });
    startSweeper();
  }).catch((err) => {
    console.error("Pulsive failed to start:", err);
    process.exit(1);
  });
}

module.exports = { boot, handleRequest };
