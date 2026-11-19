/**
 * Boots the API on a throwaway SQLite file (no PULSIVE_DATA_FILE) and checks
 * the Prisma store actually came up.
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const PORT = 4023;
const BASE = `http://127.0.0.1:${PORT}`;
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pulsive-sqlite-"));
const DB_FILE = path.join(TEST_DIR, "pulsive.db");

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ""}`);
  }
}

async function waitForServer(server) {
  for (let i = 0; i < 90; i += 1) {
    if (server.exitCode != null) return false;
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return true;
    } catch { /* booting, db push included */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function run() {
  const env = {
    ...process.env,
    PORT: String(PORT),
    DATABASE_URL: `file:${DB_FILE}`,
    PULSIVE_ALLOW_MOCK: "1",
    PULSIVE_ADMIN_TOKEN: "sqlite-admin",
    PULSIVE_PEPPER: "sqlite-test-pepper",
    PULSIVE_SWEEP_MS: "600000",
  };
  delete env.PULSIVE_DATA_FILE;

  let logs = "";
  const server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => { logs += chunk; });
  server.stderr.on("data", (chunk) => { logs += chunk; });

  try {
    const up = await waitForServer(server);
    check("SQLite server starts", up, logs.slice(-800));
    if (up) {
      const health = await (await fetch(`${BASE}/api/health`)).json();
      check("health reports the sqlite store", health.store === "sqlite" && health.auth === "jwt", JSON.stringify(health));
      const stats = await (await fetch(`${BASE}/api/stats`)).json();
      check("seed donors are loaded from SQLite", stats.donors === 5, JSON.stringify(stats));
      const hospitals = await (await fetch(`${BASE}/api/hospitals`)).json();
      check("seed facilities are verified", hospitals.length === 2 && hospitals.every((h) => h.status === "verified" && h.accreditation));
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) {
      if (logs) console.log(logs.slice(-1500));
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
