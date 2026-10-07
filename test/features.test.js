/**
 * Pulsive Features Test Suite:
 * - Donor Dashboard endpoints
 * - Hospital Post Management endpoints
 * - Blood Matching Logic & Simulation engine
 *
 * Run: node test/features.test.js
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const matching = require("../lib/matching");

const PORT = 4001;
const BASE = `http://127.0.0.1:${PORT}`;
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pulsive-features-"));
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
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  const res = await fetch(`${BASE}${route}`, {
    ...options,
    headers,
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};

const post = (route, payload, options = {}) => api(route, { method: "POST", body: JSON.stringify(payload), ...options });

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function run() {
  console.log("Starting unit tests on blood matching engine...");
  
  // 1. Unit tests on matching logic
  check("O- can donate to all 8 blood types", matching.RBC_COMPATIBILITY["O-"].length === 8);
  check("O- can only receive from O-", matching.RECIPIENT_SAFE_DONORS["O-"].length === 1 && matching.RECIPIENT_SAFE_DONORS["O-"][0] === "O-");
  check("AB+ can receive from all 8 blood types", matching.RECIPIENT_SAFE_DONORS["AB+"].length === 8);
  check("AB+ can only donate red cells to AB+", matching.RBC_COMPATIBILITY["AB+"].length === 1 && matching.RBC_COMPATIBILITY["AB+"][0] === "AB+");
  check("B+ is compatible with AB+", matching.isRbcCompatible("B+", "AB+"));
  check("B+ is incompatible with O+", !matching.isRbcCompatible("B+", "O+"));
  check("A+ is incompatible with B+", !matching.isRbcCompatible("A+", "B+"));
  check("Preset clinical scenarios defined", matching.SIMULATION_SCENARIOS.length >= 4);

  // 2. Integration tests with server
  const server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT), PULSIVE_ALLOW_MOCK: "1", PULSIVE_DATA_FILE: DATA_FILE },
    stdio: "ignore",
  });

  try {
    if (!(await waitForServer())) throw new Error("Server failed to start on port " + PORT);

    console.log("\nprivacy & role-based access control");
    // Public cannot enumerate all registered donors
    const publicDonors = await api("/api/donors");
    check("blocks public donor directory enumeration under NDPA", publicDonors.status === 403);

    // Public requests feed never discloses patient names
    const publicReqs = await api("/api/requests");
    check("public requests feed omits patient names", publicReqs.status === 200 && publicReqs.body.every((r) => r.patientName === undefined));

    console.log("\nregistered donor authentication & portal");
    // Registered donor signs in with phone or NIN
    const donorLogin = await post("/api/donors/login", { identifier: "+2348030000001" });
    check("registered donor logs in with verified phone", donorLogin.status === 200 && donorLogin.body.token && donorLogin.body.donor.id === "don_seed_1");
    check("donor response includes safe recipient types", donorLogin.body.safeRecipientTypes.includes("O+"));

    const donorLoginNin = await post("/api/donors/login", { identifier: "00000000003" });
    check("registered donor logs in with NIN", donorLoginNin.status === 200 && donorLoginNin.body.donor.bloodType === "O-");

    const donorBadLogin = await post("/api/donors/login", { identifier: "+2348099999999" });
    check("rejects unregistered phone number", donorBadLogin.status === 404);

    const donorProfile = await api("/api/donors/profile?id=don_seed_1");
    check("fetches donor profile by id", donorProfile.status === 200 && donorProfile.body.donor.id === "don_seed_1");

    const toggleAvail = await post("/api/donors/toggle-availability", { donorId: "don_seed_1", available: false });
    check("toggles donor availability to false", toggleAvail.status === 200 && toggleAvail.body.donor.available === false);

    const toggleBack = await post("/api/donors/toggle-availability", { donorId: "don_seed_1", available: true });
    check("toggles donor availability back to true", toggleBack.status === 200 && toggleBack.body.donor.available === true);

    const pledges = await api("/api/donors/pledges?donorId=don_seed_1");
    check("returns pledges list for donor", pledges.status === 200 && Array.isArray(pledges.body.pledges));
    check("donor pledges omit patient legal names", pledges.body.pledges.every((p) => p.patientName === undefined));

    const compPledge = await post("/api/donors/respond", { donorId: "don_seed_3", requestId: "req_seed_3" });
    check("accepts a compatible non-identical blood pledge (O- to A+)", compPledge.status === 200 && compPledge.body.request?.unitsFulfilled === 2);

    const incompPledge = await post("/api/donors/respond", { donorId: "don_seed_2", requestId: "req_seed_3" });
    check("rejects incompatible blood pledge (B+ to A+)", incompPledge.status === 400 && incompPledge.body.error);

    console.log("\nhospital authentication & clinical management");
    // Unauthenticated access to hospital posts is blocked
    const unauthHosp = await api("/api/hospitals/posts?hospitalId=hosp_seed_1");
    check("unauthenticated request to hospital posts returns 401", unauthHosp.status === 401);

    // Hospital staff signs in with license ID
    const hospLogin = await post("/api/hospitals/login", { hospitalId: "hosp_seed_1", licenseId: "MOH-OYO-00021" });
    check("hospital signs in with valid license ID", hospLogin.status === 200 && hospLogin.body.token);
    const hospToken = hospLogin.body.token;

    const hospBadLogin = await post("/api/hospitals/login", { hospitalId: "hosp_seed_1", licenseId: "INVALID-LICENSE" });
    check("rejects wrong license ID", hospBadLogin.status === 401);

    // Authenticated hospital fetches its posts
    const hospPosts = await api("/api/hospitals/posts?hospitalId=hosp_seed_1", {
      headers: { "x-hospital-token": hospToken },
    });
    check("fetches posts for authenticated hospital", hospPosts.status === 200 && hospPosts.body.hospital.id === "hosp_seed_1");
    check("includes summary metrics for hospital", hospPosts.body.summary && hospPosts.body.summary.totalPosts >= 1);
    check("authenticated hospital view includes patient names", hospPosts.body.posts.some((p) => p.patientName));
    check("authenticated hospital view includes pledged donor responses", Array.isArray(hospPosts.body.posts[0].responses));

    const updateStatus = await post("/api/requests/status", {
      requestId: "req_seed_1",
      hospitalId: "hosp_seed_1",
      status: "fulfilled",
    }, {
      headers: { "x-hospital-token": hospToken },
    });
    check("updates request status to fulfilled with hospital auth", updateStatus.status === 200 && updateStatus.body.request.status === "fulfilled");

    const reopenStatus = await post("/api/requests/status", {
      requestId: "req_seed_1",
      hospitalId: "hosp_seed_1",
      status: "open",
    }, {
      headers: { "x-hospital-token": hospToken },
    });
    check("reopens request status to open with hospital auth", reopenStatus.status === 200 && reopenStatus.body.request.status === "open");

    console.log("\nblood matching simulation endpoints");
    const presets = await api("/api/simulation/presets");
    check("returns simulation presets and compatibility matrix", presets.status === 200 && presets.body.scenarios.length >= 4);

    const simRun = await post("/api/simulation/run", { scenarioId: "scen_lagos_trauma" });
    check("runs simulation for trauma scenario", simRun.status === 200 && simRun.body.request.bloodType === "O-");
    check("simulation produces structured logs", Array.isArray(simRun.body.logs) && simRun.body.logs.length > 5);
    check("simulation generates escalation ladder", Array.isArray(simRun.body.escalationPlan) && simRun.body.escalationPlan.length === 3);
    check("simulation models donor response pledges", Array.isArray(simRun.body.simulatedPledges) && simRun.body.simulatedPledges.length > 0);

    const customSim = await post("/api/simulation/run", {
      customRequest: {
        bloodType: "B+",
        unitsNeeded: 2,
        state: "Lagos",
        urgency: "critical",
        patientName: "Custom Test Patient",
      },
    });
    check("runs custom simulation request", customSim.status === 200 && customSim.body.request.patientName === "Custom Test Patient");

    console.log(`\n${passed} passed, ${failed} failed\n`);
    if (failed > 0) {
      console.error("Failures:", failures);
      process.exit(1);
    }
  } finally {
    server.kill();
    try { fs.rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* cleanup */ }
  }
}

run().catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
