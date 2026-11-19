/**
 * Unit tests for ABO/Rh compatibility, donor ranking, wave escalation,
 * the keyed NIN digest, and the stubbed email notifier.
 *
 *   node test/core.test.js
 */
const crypto = require("node:crypto");
const matching = require("../lib/matching");
const waves = require("../lib/waves");
const { hashNin } = require("../lib/nin");
const notify = require("../lib/notify");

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

function donor(over) {
  return {
    id: "d",
    name: "Donor",
    bloodType: "O+",
    state: "Lagos",
    lga: "Ikeja",
    available: true,
    ninVerified: true,
    phone: "+2348030000000",
    ...over,
  };
}

async function run() {
  console.log("\nABO and Rh compatibility");
  let mismatches = 0;
  for (const donorType of matching.BLOOD_TYPES) {
    for (const recipient of matching.BLOOD_TYPES) {
      const fromDonor = matching.RBC_COMPATIBILITY[donorType].includes(recipient);
      const fromRecipient = matching.RECIPIENT_SAFE_DONORS[recipient].includes(donorType);
      if (fromDonor !== fromRecipient) mismatches += 1;
      if (recipient.endsWith("-") && donorType.endsWith("+") && fromDonor) mismatches += 1;
    }
  }
  check("donor and recipient matrices agree", mismatches === 0, String(mismatches));
  check("O- can give to every ABO/Rh type", matching.RBC_COMPATIBILITY["O-"].length === 8);
  check("O- can only receive O-", matching.RECIPIENT_SAFE_DONORS["O-"].join() === "O-");
  check("AB+ can receive from every type", matching.RECIPIENT_SAFE_DONORS["AB+"].length === 8);
  check("AB+ can only give red cells to AB+", matching.RBC_COMPATIBILITY["AB+"].join() === "AB+");
  check("O+ cannot give to O-", !matching.isRbcCompatible("O+", "O-"));
  check("A- can give to AB+", matching.isRbcCompatible("A-", "AB+"));
  check("B+ cannot give to A+", !matching.isRbcCompatible("B+", "A+"));
  check("unknown type is not compatible", !matching.isRbcCompatible("O+", "C+") && !matching.isRbcCompatible("nope", "O+"));

  console.log("\nranking by distance, cooldown, availability, urgency");
  const hospital = { bloodType: "O+", state: "Lagos", urgency: "critical", lat: 6.5244, lon: 3.3792 };
  const nearCompatible = donor({ id: "near-o-neg", bloodType: "O-", lat: 6.55, lon: 3.4, state: "Lagos" });
  const farExact = donor({ id: "far-o-pos", bloodType: "O+", lat: 9.0765, lon: 7.3986, state: "FCT - Abuja" });
  const paused = donor({ id: "paused", bloodType: "O+", available: false, lat: 6.53, lon: 3.38 });
  const cooling = donor({
    id: "cooling",
    bloodType: "O+",
    lat: 6.53,
    lon: 3.38,
    lastDonationAt: new Date().toISOString(),
  });
  const incompatible = donor({ id: "wrong", bloodType: "B+", lat: 6.53, lon: 3.38 });
  const critical = matching.matchDonorsForRequest(hospital, [farExact, nearCompatible, paused, cooling, incompatible]);
  check("critical request ranks a nearby compatible donor above a distant exact donor",
    critical.ranked[0].donor.id === "near-o-neg" && critical.ranked[1].donor.id === "far-o-pos",
    critical.ranked.map((r) => `${r.donor.id}:${r.score}`).join(", "));
  check("unavailable donors are left out of the ranking", critical.ranked.every((r) => r.donor.id !== "paused"));
  check("donors inside the cooldown are left out of the ranking", critical.ranked.every((r) => r.donor.id !== "cooling"));
  check("cooldown is reported on its own", critical.cooldownDonors.some((c) => c.donor.id === "cooling"));
  check("incompatible donors are left out of the ranking", critical.ranked.every((r) => r.donor.id !== "wrong"));
  check("a ranked row records distance", typeof critical.ranked[0].distanceKm === "number" && critical.ranked[0].distanceKm < 20);

  const scheduled = matching.matchDonorsForRequest(
    { ...hospital, urgency: "scheduled" },
    [nearCompatible, farExact]
  );
  check("a scheduled request prefers the exact type over a nearer compatible donor",
    scheduled.ranked[0].donor.id === "far-o-pos",
    scheduled.ranked.map((r) => r.donor.id).join(", "));

  const byState = matching.matchDonorsForRequest(
    { bloodType: "A+", state: "Lagos", urgency: "week" },
    [
      donor({ id: "far-exact", bloodType: "A+", state: "Kano" }),
      donor({ id: "near-compat", bloodType: "O-", state: "Lagos", lga: "Ikeja" }),
    ]
  );
  check("without coordinates an exact match still outranks a same-state compatible donor",
    byState.ranked[0].donor.id === "far-exact");
  check("cooldown remaining names a future day", matching.cooldownRemaining(cooling).daysLeft >= 1);
  check("an old donation is not in cooldown", matching.cooldownRemaining({ lastDonationAt: "2020-01-01T00:00:00.000Z" }) === null);

  console.log("\nwave escalation");
  process.env.PULSIVE_WAVE_SIZE = "3";
  const request = { id: "r", units: 1, urgency: "critical", status: "open", responses: [] };
  const ranked = [1, 2, 3, 4, 5, 6, 7].map((i) => ({ donor: { id: `d${i}` } }));
  const first = waves.initOutreach(ranked, request, 0);
  check("the first wave is capped", first.length === 3 && request.outreach.notifiedIds.length === 3);
  check("the next wave waits", waves.dueWave(request, 60 * 1000) === null);
  const due = waves.dueWave(request, 11 * 60 * 1000);
  check("the next wave is the following slice", due && due[0] === "d4" && due.length === 3, JSON.stringify(due));
  waves.markWaveSent(request, due, 11 * 60 * 1000);
  const last = waves.dueWave(request, 22 * 60 * 1000);
  check("a later wave continues down the ranking", last && last[0] === "d7" && last.length === 1);
  request.responses.push({ status: "pledged" });
  check("enough pledges stop the waves", waves.dueWave(request, 99 * 60 * 1000) === null);
  delete process.env.PULSIVE_WAVE_SIZE;

  console.log("\nkeyed NIN digest");
  const nin = "12345678901";
  const a = hashNin(nin, "pepper-a");
  const b = hashNin(nin, "pepper-a");
  check("the same NIN and pepper always hash the same", a === b);
  check("a different pepper changes the digest", a !== hashNin(nin, "pepper-b"));
  check("a different NIN changes the digest", a !== hashNin("12345678902", "pepper-a"));
  check("the digest is 64 hex characters", /^[a-f0-9]{64}$/.test(a));
  check("it is not SHA-256 of the raw NIN", a !== crypto.createHash("sha256").update(nin).digest("hex"));
  check("it is not SHA-256 of the prefixed NIN", a !== crypto.createHash("sha256").update(`nin:${nin}`).digest("hex"));
  check("the digest does not contain the NIN", !a.includes(nin));
  check("an empty pepper is refused", (() => { try { hashNin(nin, ""); return false; } catch { return true; } })());

  console.log("\nstubbed email notifier");
  const db = { notifications: [] };
  const sent = await notify.send({
    db, to: "donor@example.com", kind: "otp", data: { code: "123456" }, channel: "email",
  });
  check("email without a webhook is a stubbed success", sent.ok && sent.stubbed);
  check("the stub records the channel and does not pretend to be SMS",
    db.notifications[0].channel === "email" && db.notifications[0].provider === "email-stub");

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) {
    failures.forEach((f) => console.log(`  - ${f}`));
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
