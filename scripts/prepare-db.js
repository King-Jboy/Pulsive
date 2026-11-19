/**
 * Generate the Prisma client for SQLite (local) or Postgres (Vercel / Neon /
 * Supabase). Does not print or require any secret; DATABASE_URL is read from
 * the environment or defaulted to a local file.
 *
 *   node scripts/prepare-db.js                 # generate + db push
 *   node scripts/prepare-db.js --generate-only
 *   PULSIVE_PRISMA_PROVIDER=postgres node scripts/prepare-db.js
 */
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const schemaPath = path.join(root, "prisma", "schema.prisma");

const envFile = path.join(root, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const providerFlag = (process.env.PULSIVE_PRISMA_PROVIDER || "").toLowerCase();
const url = process.env.DATABASE_URL || `file:${path.join(root, "data", "pulsive.db")}`;
const postgres = providerFlag
  ? providerFlag === "postgres" || providerFlag === "postgresql"
  : /^postgres(ql)?:/i.test(url);
process.env.DATABASE_URL = url;

let schema = fs.readFileSync(schemaPath, "utf8");
schema = schema.replace(/provider\s*=\s*"(sqlite|postgresql)"/, `provider = "${postgres ? "postgresql" : "sqlite"}"`);
fs.writeFileSync(schemaPath, schema);

const generateOnly = process.argv.includes("--generate-only");
execSync("npx prisma generate", { cwd: root, stdio: "inherit", env: process.env });
if (!generateOnly) {
  const flag = postgres ? "" : " --accept-data-loss";
  execSync(`npx prisma db push --skip-generate${flag}`, { cwd: root, stdio: "inherit", env: process.env });
}
console.log(`Prisma client ready (${postgres ? "postgresql" : "sqlite"}).`);
