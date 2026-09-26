/**
 * Go-live preflight. Tells you exactly what is missing before you open sign-ups,
 * instead of finding out from a 503 in front of a real donor.
 *
 *   node preflight.js
 */
const fs = require("node:fs");
const path = require("node:path");

// Load .env if present, without adding a dependency.
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const v = (name) => (process.env[name] || "").trim();
const has = (name) => Boolean(v(name));

const IDENTITY_KEYS = {
  dojah: ["DOJAH_APP_ID", "DOJAH_SECRET_KEY"],
  mono: ["MONO_SECRET_KEY"],
  verifyme: ["VERIFYME_API_KEY"],
  checkmyninbvn: ["CHECKMYNINBVN_KEY"],
};
const CAC_KEYS = { dojah: ["DOJAH_APP_ID", "DOJAH_SECRET_KEY"], verifyme: ["VERIFYME_API_KEY"] };

const rows = [];
const add = (ok, area, what) => rows.push({ ok, area, what });

// 1. identity provider
const identityProvider = (v("PULSIVE_IDENTITY_PROVIDER") || "mock").toLowerCase();
if (identityProvider === "mock") {
  add(false, "Identity", "No provider set. Every NIN will be refused with a 503. Set PULSIVE_IDENTITY_PROVIDER.");
} else if (IDENTITY_KEYS[identityProvider]) {
  const missing = IDENTITY_KEYS[identityProvider].filter((k) => !has(k));
  add(
    missing.length === 0,
    "Identity",
    missing.length
      ? `${identityProvider} selected but ${missing.join(" and ")} not set.`
      : `${identityProvider} configured.`
  );
} else {
  add(false, "Identity", `Unknown provider "${identityProvider}". Use one of: ${Object.keys(IDENTITY_KEYS).join(", ")}.`);
}

// 2. hospital verification
const cacProvider = (v("PULSIVE_CAC_PROVIDER") || "mock").toLowerCase();
if (cacProvider === "mock") {
  add(has("PULSIVE_ADMIN_TOKEN"), "Hospitals", has("PULSIVE_ADMIN_TOKEN")
    ? "No CAC provider. Hospitals register into manual review and you approve them at /api/admin/hospitals."
    : "No CAC provider and no PULSIVE_ADMIN_TOKEN. Hospitals can register, but nothing can ever approve them, so the service stays inoperable.");
} else {
  const missing = (CAC_KEYS[cacProvider] || []).filter((k) => !has(k));
  add(missing.length === 0, "Hospitals", missing.length ? `${cacProvider} needs ${missing.join(" and ")}.` : `${cacProvider} configured.`);
}

// 3. location
const geoOk = has("GEOAPIFY_KEY") || has("GOOGLE_MAPS_KEY");
add(geoOk, "Location", geoOk
  ? `Geocoding set (${has("GEOAPIFY_KEY") ? "Geoapify" : "Google"}).`
  : "No geocoding key. Live location checking is switched off.");

// 4. notifications
const notifyTransport = (v("PULSIVE_NOTIFY_TRANSPORT") || "log").toLowerCase();
if (notifyTransport === "log") {
  add(false, "Alerts", "Transport is log, so no donor will actually be reached. Nothing has been sent to a phone.");
} else if (notifyTransport === "termii") {
  const missing = !has("TERMII_API_KEY") ? "TERMII_API_KEY" : !has("TERMII_SENDER_ID") ? "TERMII_SENDER_ID" : null;
  add(!missing, "Alerts", missing ? `termii selected but ${missing} is not set.` : "termii configured.");
  add((v("TERMII_CHANNEL") || "dnd") === "dnd", "Alerts", `Channel is "${v("TERMII_CHANNEL") || "dnd"}". The generic route cannot reach do-not-disturb numbers and is blocked by MTN overnight.`);
} else if (notifyTransport === "africastalking") {
  add(has("AFRICAS_TALKING_API_KEY"), "Alerts", "africastalking selected but AFRICAS_TALKING_API_KEY is not set.");
} else {
  add(has("PULSIVE_NOTIFY_WEBHOOK_URL"), "Alerts", `Transport "${notifyTransport}" selected but PULSIVE_NOTIFY_WEBHOOK_URL is not set.`);
}
add(has("PULSIVE_DLR_URL"), "Alerts", has("PULSIVE_DLR_URL")
  ? "Delivery receipts wired, so you will know whether an alert arrived."
  : "No delivery receipt URL. You will not know whether an alert arrived, only that it was sent.");

// 5. secrets
add(has("PULSIVE_TICKET_SECRET"), "Security", has("PULSIVE_TICKET_SECRET")
  ? "Ticket secret set. Verification tickets are signed with it."
  : "PULSIVE_TICKET_SECRET not set. Verification tickets fall back to a development default.");
add(has("PULSIVE_PEPPER"), "Security", has("PULSIVE_PEPPER")
  ? "Pepper set. The NIN digest is keyed with it."
  : "PULSIVE_PEPPER not set. The NIN digest falls back to a development default, and changing it later orphans every donor.");

// 6. the privacy notice must have no placeholders left
const privacy = path.join(__dirname, "public", "privacy.html");
if (fs.existsSync(privacy)) {
  const placeholders = (fs.readFileSync(privacy, "utf8").match(/REQUIRED BEFORE LAUNCH/g) || []).length;
  add(placeholders === 0, "Legal", placeholders
    ? `Privacy notice still has ${placeholders} items marked REQUIRED BEFORE LAUNCH.`
    : "Privacy notice has no placeholders left.");
} else {
  add(false, "Legal", "public/privacy.html is missing.");
}

const blocking = rows.filter((r) => !r.ok);
const pad = (s, n) => String(s).padEnd(n);
console.log("\nPulsive go-live preflight\n");
for (const r of rows) {
  console.log(`  ${r.ok ? "ok  " : "MISS"}  ${pad(r.area, 10)} ${r.what}`);
}
console.log(`\n${rows.length - blocking.length} of ${rows.length} ready.`);
if (blocking.length) {
  console.log(`\n${blocking.length} thing(s) between you and a public launch. Set them in .env (see .env.example).`);
  process.exitCode = 1;
} else {
  console.log("\nConfiguration looks complete. Remember the approvals that are not code: NIMC, NBSA, NDPC, and the Sender ID.");
}
