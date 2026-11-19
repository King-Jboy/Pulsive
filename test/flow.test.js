/**
 * Request / response flow: phone OTP, decline, cooldown, ranked matches, admin JWT.
 * Runs against the JSON store so it does not need Postgres.
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const PORT = 4017;
const BASE = `http://127.0.0.1:${PORT}`;
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pulsive-flow-"));
const DATA_FILE = path.join(TEST_DIR, "db.json");

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    failures.push(`${name}${detail ? ` -> ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ""}`);
  }
}

const api = async (route, options = {}) => {
  const res = await fetch(`${BASE}${route}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};
const post = (route, payload, options) => api(route, { method: "POST", body: JSON.stringify(payload), ...options });

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function run() {
  const server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: {
      ...process.env,
      PORT: String(PORT),
      PULSIVE_DATA_FILE: DATA_FILE,
      PULSIVE_ALLOW_MOCK: "1",
      PULSIVE_ADMIN_TOKEN: "test-admin-token",
      PULSIVE_RATE_LIMIT: "200",
      PULSIVE_WRITE_LIMIT: "200",
      PULSIVE_SWEEP_MS: "600000",
      PULSIVE_PEPPER: "flow-test-pepper",
    },
    stdio: "ignore",
  });

  try {
    if (!(await waitForServer())) throw new Error("server did not start");

    console.log("\nphone OTP");
    const requested = await post("/api/auth/otp/request", { phone: "08031234567", purpose: "donor" });
    check("OTP request is accepted", requested.status === 200 && /^\d{6}$/.test(requested.body.debugCode || ""), JSON.stringify(requested.body));
    const db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const row = (db.otps || [])[0];
    check("the stored OTP is a hash, not the code", row && row.codeHash !== requested.body.debugCode && !JSON.stringify(row).includes(requested.body.debugCode));
    const wrong = await post("/api/auth/otp/verify", { phone: "08031234567", purpose: "donor", code: "000000" });
    check("a wrong OTP is rejected", wrong.status === 400);
    const verified = await post("/api/auth/otp/verify", { phone: "+2348031234567", purpose: "donor", code: requested.body.debugCode });
    check("the right OTP issues a phone ticket", verified.status === 200 && typeof verified.body.phoneTicket === "string");

    console.log("\nadmin JWT");
    const admin = await post("/api/admin/login", { password: "test-admin-token" });
    check("admin login returns a three-part JWT", admin.status === 200 && admin.body.token.split(".").length === 3);
    const queue = await api("/api/admin/hospitals", { headers: { Authorization: `Bearer ${admin.body.token}` } });
    check("the admin JWT can read the review queue", queue.status === 200 && Array.isArray(queue.body.hospitals));
    const badAdmin = await post("/api/admin/login", { password: "nope" });
    check("a wrong admin password is rejected", badAdmin.status === 401);

    console.log("\ndecline, cooldown, and matches");
    const declined = await post("/api/donors/respond", {
      donorId: "don_seed_5", requestId: "req_seed_2", decision: "decline",
    });
    check("a donor can decline", declined.status === 200 && declined.body.decision === "declined");
    check("a decline does not count as a unit", declined.body.request.unitsFulfilled === 0);
    const again = await post("/api/donors/respond", {
      donorId: "don_seed_5", requestId: "req_seed_2", decision: "accept",
    });
    check("a donor cannot answer twice", again.status === 409);

    const stored = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const cooling = stored.donors.find((d) => d.id === "don_seed_1");
    cooling.lastDonationAt = new Date().toISOString();
    fs.writeFileSync(DATA_FILE, JSON.stringify(stored, null, 2));
    const blocked = await post("/api/donors/respond", { donorId: "don_seed_1", requestId: "req_seed_1" });
    check("a donor in cooldown cannot pledge", blocked.status === 409 && /donate again/i.test(blocked.body.error || ""), blocked.body.error);

    const openMatches = await api("/api/requests/req_seed_2/matches");
    check("matches are not public", openMatches.status === 401);
    const login = await post("/api/hospitals/login", { hospitalId: "hosp_seed_2", licenseId: "MOH-LAG-00113" });
    const matches = await api("/api/requests/req_seed_2/matches", {
      headers: { Authorization: `Bearer ${login.body.token}` },
    });
    const ids = (matches.body.matches || []).map((m) => m.donor.id);
    check("a verified hospital sees ranked matches", matches.status === 200 && ids.includes("don_seed_3"), JSON.stringify(ids));
    check("an incompatible donor is not in the ranking", !ids.includes("don_seed_2"));
    check("the hospital can see a matched phone number",
      (matches.body.matches || []).some((m) => String(m.donor.phone || "").startsWith("+234")));

    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) {
      failures.forEach((f) => console.log(`  - ${f}`));
      process.exitCode = 1;
    }
  } finally {
    server.kill();
    try { fs.rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* cleanup */ }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
