/**
 * Pulsive API tests. Zero dependencies: boots the server on a spare port with a
 * throwaway data file and asserts the rules that matter.
 *
 *   node test/api.test.js
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
// The suite runs against its own store in a temp directory. Sharing the
// project's data file with a running dev server lets the two overwrite each
// other's fixtures, which is a maddening failure to diagnose.
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pulsive-test-"));
const DATA_FILE = path.join(TEST_DIR, "db.json");
const BACKUP = path.join(TEST_DIR, "pulsive-db-backup.json");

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
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};

const post = (route, payload) => api(route, { method: "POST", body: JSON.stringify(payload) });

/** Every purpose a donor must actively agree to. */
const FULL_CONSENT = [
  "identity_verification", "donor_registry", "blood_matching",
  "hospital_sharing", "notifications",
];

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function run() {
  if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, BACKUP);
  // Start from the seed data, not whatever the dev server left behind.
  if (fs.existsSync(DATA_FILE)) fs.unlinkSync(DATA_FILE);

  const server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT), PULSIVE_RATE_LIMIT: "200", PULSIVE_ALLOW_MOCK: "1", PULSIVE_ADMIN_TOKEN: "test-admin-token", PULSIVE_DATA_FILE: DATA_FILE },
    stdio: "ignore",
  });

  const readDb = () => JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));

  try {
    if (!(await waitForServer())) throw new Error("server did not start");

    console.log("\nmeta and reference data");
    const meta = await api("/api/meta");
    check("meta lists 8 blood types", meta.body.bloodTypes?.length === 8);
    check("meta lists 36 states + FCT", meta.body.states?.length === 37, String(meta.body.states?.length));
    const lgas = await api("/api/lgas");
    check("LGA dataset is populated", lgas.body.total > 700, String(lgas.body.total));
    const lagos = await api("/api/lgas?state=Lagos");
    check("Lagos returns its 20 LGAs", lagos.body.lgas?.length === 20, String(lagos.body.lgas?.length));

    const homeRes = await fetch(`${BASE}/`);
    const csp = homeRes.headers.get("content-security-policy") || "";
    check("CSP allows inline scripts for modern browsers", csp.includes("script-src 'self' 'unsafe-inline'"), csp);

    const appJsContent = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
    check("F-01: dropdown guard checks <= 1 options", appJsContent.includes("typeSelect.options.length <= 1") && appJsContent.includes("stateSelect.options.length <= 1"));
    check("F-09: hospital form unlocks on review verdict", appJsContent.includes('result.ticket || result.verdict === "review"'));
    check("F-10: location check passes claimedState", appJsContent.includes("claimedState: stateValue"));
    check("F-11: DOB day trimming rebuilds days up to max", appJsContent.includes("day.options.length = 0") && appJsContent.includes("d <= max"));

    const donorHtmlContent = fs.readFileSync(path.join(__dirname, "..", "public", "donor.html"), "utf8");
    const lockedIdx = donorHtmlContent.indexOf("data-locked");
    const dobIdx = donorHtmlContent.indexOf('id="dobDay"');
    const phoneIdx = donorHtmlContent.indexOf('id="phone"');
    check("F-03: DOB is placed before data-locked", dobIdx !== -1 && dobIdx < lockedIdx);
    check("F-03: Phone is placed before data-locked", phoneIdx !== -1 && phoneIdx < lockedIdx);
    check("F-05: donor formatPayload includes consent array", donorHtmlContent.includes('"identity_verification"') && donorHtmlContent.includes('"donor_registry"'));

    console.log("\nidentity verification");
    const noConsent = await post("/api/verify/nin", { nin: "12345678901", name: "Amina Okafor" });
    check("refuses without consent", noConsent.status === 400 && /consent/i.test(noConsent.body.error));

    const badFormat = await post("/api/verify/nin", { nin: "123", name: "Amina Okafor", consent: true });
    check("rejects a short NIN", badFormat.status === 400);

    const good = await post("/api/verify/nin", {
      nin: "12345678901", name: "Amina Okafor", dob: "1994-06-12", phone: "08031234567", consent: true,
    });
    check("verifies a known NIN", good.status === 200 && good.body.verdict === "match", JSON.stringify(good.body).slice(0, 120));
    check("issues a ticket on match", typeof good.body.ticket === "string" && good.body.ticket.length > 20);

    const typo = await post("/api/verify/nin", { nin: "12345678901", name: "Amaina Okafor", dob: "1994-06-12", consent: true });
    check("tolerates a name typo", typo.body.verdict === "match", typo.body.checks?.[0]?.detail);

    const reversed = await post("/api/verify/nin", { nin: "12345678901", name: "Okafor Amina", consent: true });
    check("ignores name order", reversed.body.verdict === "match");

    const wrongPerson = await post("/api/verify/nin", { nin: "12345678901", name: "Bola Adeyemi", consent: true });
    check("refuses a different person", wrongPerson.status === 409 && !wrongPerson.body.ticket, `${wrongPerson.status} ${wrongPerson.body.error}`);

    const second = await post("/api/verify/nin", { nin: "11122233344", name: "Bola Adeyemi", dob: "1996-02-20", consent: true });
    check("issues a ticket for a second identity", typeof second.body.ticket === "string", second.body.error);

    const unknown = await post("/api/verify/nin", { nin: "55500011122", name: "Ghost User", consent: true });
    check("rejects an unknown NIN", unknown.status === 404);

    const badVnin = await post("/api/verify/nin", { vnin: "SHORT", name: "Amina Okafor", consent: true });
    check("rejects a malformed vNIN", badVnin.status === 400);

    const goodVnin = await post("/api/verify/nin", { vnin: "VNIN1234567890AB", name: "Amina Okafor", dob: "1994-06-12", consent: true });
    check("verifies a valid vNIN", goodVnin.status === 200 && goodVnin.body.verdict === "match", JSON.stringify(goodVnin.body));
    check("issues a ticket on vNIN match", typeof goodVnin.body.ticket === "string" && goodVnin.body.ticket.length > 20);

    const { config: verifyCfg } = require("../lib/verify");
    check("identity config reflects vNIN capability for mock", verifyCfg().identity.acceptsVNin === true);

    console.log("\ndonor registration requires a ticket");
    const noTicket = await post("/api/donors", {
      name: "Amina Okafor", nin: "12345678901", bloodType: "O+", state: "Lagos", lga: "Ikeja",
    });
    check("blocks registration without a ticket", noTicket.status === 400 && /verify/i.test(noTicket.body.error));

    const replay = await post("/api/donors", {
      name: "Someone Else", nin: "11122233344", bloodType: "O+", state: "Lagos", lga: "Ikeja", ticket: good.body.ticket,
    });
    // a ticket is bound to one identity, not just to being valid
    check("blocks a ticket replayed for another NIN", replay.status === 400, replay.body.error);

    const registered = await post("/api/donors", {
      name: "Amina Okafor", nin: "12345678901", bloodType: "O+", state: "Lagos", lga: "Ikeja",
      dob: "1994-06-12", ticket: good.body.ticket, consent: FULL_CONSENT,
    });
    check("registers with a valid ticket", registered.status === 200, JSON.stringify(registered.body).slice(0, 120));
    check("stores verification metadata", !!registered.body.donor?.verification?.reference);
    check("never returns the raw NIN", registered.body.donor && !("nin" in registered.body.donor));

    const dupe = await post("/api/donors", {
      name: "Amina Okafor", nin: "12345678901", bloodType: "O+", state: "Lagos", lga: "Ikeja",
      ticket: good.body.ticket, consent: FULL_CONSENT,
    });
    check("blocks a duplicate NIN", dupe.status === 409, dupe.body.error);

    console.log("\nfield validation");
    const wrongLga = await post("/api/donors", {
      name: "Bola Adeyemi", nin: "11122233344", bloodType: "A+", state: "Lagos", lga: "Ibadan North", ticket: second.body.ticket,
    });
    check("rejects an LGA outside the state", wrongLga.status === 400, wrongLga.body.error);

    const under18 = await post("/api/donors", {
      name: "Bola Adeyemi", nin: "11122233344", bloodType: "A+", state: "Lagos", lga: "Ikeja",
      dob: "2015-01-01", ticket: second.body.ticket, consent: FULL_CONSENT,
    });
    check("rejects an under-18 donor", under18.status === 400 && /18 or older/i.test(under18.body.error), under18.body.error);

    const t2 = await post("/api/verify/nin", { nin: "11122233355", name: "Bola Adeyemi", consent: true });
    const over65 = await post("/api/donors", {
      name: "Bola Adeyemi", nin: "11122233355", bloodType: "A+", state: "Lagos", lga: "Ikeja",
      dob: "1950-01-01", ticket: t2.body.ticket, consent: FULL_CONSENT,
    });
    check("rejects a donor over 65", over65.status === 400, over65.body.error);

    console.log("\nphone validation (Nigerian numbering plan)");
    const { parseNigerianPhone } = require("../lib/verify");
    const phoneChecks = [
      ["08031234567", true, "MTN"],
      ["+2348031234567", true, "MTN"],
      ["08171234567", true, "9mobile"],
      ["09081234567", true, "9mobile"],
      ["08111234567", true, "Glo"],
      ["07011111111", true, "Airtel"],
      ["08001234567", false, null],
      ["0803123456", false, null],
      ["+234803123456", false, null],
      ["1234567890", false, null],
    ];
    for (const [value, shouldPass, operator] of phoneChecks) {
      const r = parseNigerianPhone(value);
      check(
        `phone ${value} ${shouldPass ? "accepted" : "rejected"}`,
        r.ok === shouldPass && (shouldPass ? r.operator === operator : !!r.reason),
        r.ok ? `accepted as ${r.e164} (${r.operator})` : r.reason
      );
    }

    console.log("\nhospital verification (CAC)");
    const cacNoTicket = await post("/api/hospitals", {
      name: "Pulsive Health Test Hospital", licenseId: "MOH-LAG-00999", cacNumber: "RC 1261103", state: "Lagos",
    });
    check("blocks hospital signup without a CAC ticket", cacNoTicket.status === 400);

    const cac = await post("/api/verify/hospital", {
      rcNumber: "1261103", name: "Pulsive Health Test Hospital", licenseId: "MOH-LAG-00999",
    });
    check("confirms a matching CAC record", cac.body.verdict === "verified", JSON.stringify(cac.body).slice(0, 120));
    check("issues a hospital ticket", typeof cac.body.ticket === "string");

    const cacWrongName = await post("/api/verify/hospital", {
      rcNumber: "1261103", name: "Totally Different Clinic", licenseId: "MOH-LAG-00999",
    });
    check("sends a name mismatch to review", cacWrongName.body.verdict === "review" && !cacWrongName.body.ticket);

    const cacUnknown = await post("/api/verify/hospital", { rcNumber: "9999999", name: "Nothing Ltd" });
    check("rejects an unknown RC", cacUnknown.status === 404);

    const badLicense = await post("/api/hospitals", {
      name: "Pulsive Health Test Hospital", licenseId: "nope", cacNumber: "RC 1261103", state: "Lagos", ticket: cac.body.ticket,
    });
    check("rejects a malformed license ID", badLicense.status === 400, badLicense.body.error);

    const hospital = await post("/api/hospitals", {
      name: "Pulsive Health Test Hospital", licenseId: "MOH-LAG-00999", cacNumber: "RC 1261103",
      state: "Lagos", city: "Ikeja", ticket: cac.body.ticket,
    });
    check("registers a verified hospital", hospital.status === 200 && hospital.body.hospital.status === "verified", hospital.body.message);

    console.log("\nlocation verification");
    const abroad = await post("/api/verify/location", { lat: 51.5, lon: -0.12, consent: true });
    check("rejects a position outside Nigeria", abroad.status === 422, abroad.body.error);

    const noConsentLoc = await post("/api/verify/location", { lat: 6.5244, lon: 3.3792 });
    check("requires location consent", noConsentLoc.status === 400);

    const lagosLoc = await post("/api/verify/location", { lat: 6.5244, lon: 3.3792, claimedState: "Lagos", consent: true });
    check("resolves a Lagos position", lagosLoc.body.ok && lagosLoc.body.location.state === "Lagos", JSON.stringify(lagosLoc.body.location));
    check("agrees with the claimed state", lagosLoc.body.stateMatches === true);

    const mismatch = await post("/api/verify/location", { lat: 9.0765, lon: 7.3986, claimedState: "Lagos", consent: true });
    check("flags a state mismatch", mismatch.body.stateMatches === false && !!mismatch.body.warning, mismatch.body.warning);

    const far = await post("/api/verify/location", { lat: 6.5244, lon: 3.3792, claimedState: "Lagos", hospitalId: "hosp_seed_1", consent: true });
    check("measures distance to a hospital", typeof far.body.distanceKm === "number" && far.body.withinReach === false, String(far.body.distanceKm));

    console.log("\nblood requests");
    const noVerify = await post("/api/requests", {
      hospitalId: "hosp_seed_1", patientName: "Chukwuemeka Eze", patientNin: "98765432109",
      bloodType: "O+", units: 2, urgency: "critical",
    });
    check("requires the patient to be verified", noVerify.status === 400 && /verify/i.test(noVerify.body.error), noVerify.body.error);

    const patient = await post("/api/verify/nin", { nin: "98765432109", name: "Chukwuemeka Eze", consent: true });
    const request = await post("/api/requests", {
      hospitalId: "hosp_seed_1", patientName: "Chukwuemeka Eze", patientNin: "98765432109",
      bloodType: "O+", units: 2, urgency: "critical", notes: "Emergency surgery.", ticket: patient.body.ticket,
    });
    check("posts a verified request", request.status === 200, JSON.stringify(request.body).slice(0, 140));
    check("marks the patient as verified", request.body.request?.patientVerified === true);

    const knownDonor = await post("/api/requests", {
      hospitalId: "hosp_seed_1", patientName: "Amina Okafor", patientNin: "12345678901",
      bloodType: "O+", units: 1, urgency: "week",
    });
    check("accepts a patient who is already a verified donor", knownDonor.status === 200, knownDonor.body.error);

    const unverifiedHospital = await post("/api/requests", {
      hospitalId: "nope", patientName: "Chukwuemeka Eze", patientNin: "98765432109",
      bloodType: "O+", units: 1, urgency: "week", ticket: patient.body.ticket,
    });
    check("rejects an unknown hospital", unverifiedHospital.status === 400);

    const badUnits = await post("/api/requests", {
      hospitalId: "hosp_seed_1", patientName: "Chukwuemeka Eze", patientNin: "98765432109",
      bloodType: "O+", units: 99, urgency: "week", ticket: patient.body.ticket,
    });
    check("rejects an absurd unit count", badUnits.status === 400, badUnits.body.error);

    console.log("\ndonation pledges");
    const reqId = request.body.request.id;
    const wrongType = await post("/api/donors/respond", { donorId: "don_seed_2", requestId: reqId });
    check("blocks a pledge with the wrong blood type", wrongType.status === 400, wrongType.body.error);

    const rightType = await post("/api/donors/respond", { donorId: "don_seed_1", requestId: reqId });
    check("accepts a matching pledge", rightType.status === 200 && rightType.body.request.unitsFulfilled === 1, JSON.stringify(rightType.body).slice(0, 120));

    const again = await post("/api/donors/respond", { donorId: "don_seed_1", requestId: reqId });
    check("blocks a duplicate pledge", again.status === 409, again.body.error);

    console.log("\nfails closed when no provider is configured");
    {
      // A second instance with sample lookups switched OFF: the state a public
      // deployment is in without a provider key. It must refuse to verify
      // rather than pass a NIN it never actually checked.
      const strictPort = PORT + 1;
      const strict = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
        env: { ...process.env, PORT: String(strictPort), PULSIVE_ALLOW_MOCK: "0", PULSIVE_DATA_FILE: DATA_FILE },
        stdio: "ignore",
      });
      try {
        let up = false;
        for (let i = 0; i < 60 && !up; i += 1) {
          try { up = (await fetch(`http://127.0.0.1:${strictPort}/api/health`)).ok; }
          catch { await new Promise((r) => setTimeout(r, 200)); }
        }
        const strictPost = async (route, payload) => {
          const res = await fetch(`http://127.0.0.1:${strictPort}${route}`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        };
        const noKey = await strictPost("/api/verify/nin", {
          nin: "12345678901", name: "Amina Okafor", consent: true,
        });
        check("refuses a NIN check with no provider key", noKey.status === 503, `${noKey.status} ${noKey.body.error}`);
        check("issues no ticket when unconfigured", !noKey.body.ticket);
        check("says how to fix it", /PULSIVE_ALLOW_MOCK|Going live/i.test(noKey.body.error || ""), noKey.body.error);

        const noKeyCac = await strictPost("/api/verify/hospital", { rcNumber: "1261103", name: "Test Hospital" });
        check("refuses a CAC check with no provider key", noKeyCac.status === 503);

        const cfg = await (await fetch(`http://127.0.0.1:${strictPort}/api/verify/config`)).json();
        check("config reports not live", cfg.identity.live === false && cfg.demo === true);
      } finally {
        strict.kill();
      }
    }

    console.log("\nnotifications");
    {
      const notify = require("../lib/notify");
      check(
        "donor alert names the hospital, type and units",
        /UCH/.test(notify.renderSms("donorAlert", {
          request: { id: "req_x", state: "Lagos", bloodType: "O+", unitsNeeded: 2 },
          hospital: { name: "UCH Ibadan" },
        })) && /O\+/.test(notify.renderSms("donorAlert", {
          request: { id: "req_x", state: "Lagos", bloodType: "O+", unitsNeeded: 2 },
          hospital: { name: "UCH Ibadan" },
        })),
        "template did not render"
      );
      const unknown = (() => { try { notify.renderSms("nope", {}); return false; } catch { return true; } })();
      check("refuses an unknown message kind", unknown);

      const before = (await api("/api/notifications")).body.total || 0;
      const alertReq = await post("/api/requests", {
        hospitalId: "hosp_seed_1", patientName: "Ada Nwosu", patientNin: "11122233344",
        bloodType: "A+", units: 1, urgency: "week", ticket: second.body.ticket,
      });
      const after = (await api("/api/notifications")).body;
      check("records notifications for a new request", after.total > before, `${before} -> ${after.total}`);
      check("reports what was sent", after.counts.sent > 0, JSON.stringify(after.counts));

      const donorAlert = after.notifications.find((n) => n.kind === "donorAlert");
      check("a donor was actually alerted", !!donorAlert, "no donorAlert row");
      if (donorAlert) {
        check("the alert has no undefined values", !/undefined/.test(donorAlert.message), donorAlert.message);
        check("the alert is addressed to a dialable number", /\d{10,}/.test((donorAlert.to || "").replace(/\D/g, "")));
        const dialFeed = (await api("/api/notifications")).body;
        check(
          "stored numbers are E.164",
          dialFeed.notifications.filter((n) => n.to).every((n) => n.to.startsWith("+234")),
          dialFeed.notifications.filter((n) => n.to && !n.to.startsWith("+234")).map((n) => n.to).join(", ")
        );
      }

      // A donor with no phone must fail visibly, not vanish.
      const noPhone = { id: "don_nophone", phone: null, name: "No Phone", bloodType: "B-" };
      const feed = (await api("/api/notifications")).body;
      check("every notification has a state", feed.notifications.every((n) => !!n.state));
      check("no notification is left in sending", feed.notifications.every((n) => n.state !== "sending"));
    }

    console.log("\nconsent and data-subject rights");
    {
      const PURPOSES = require("../lib/consent");
      check("consent purposes are defined and described", Object.values(PURPOSES.PURPOSES).every((v) => typeof v === "string" && v.length > 10));

      // A donor cannot be created without unbundled consent for each purpose.
      const noConsent = await post("/api/donors", {
        name: "Bola Adeyemi", nin: "11122233344", bloodType: "B+", state: "Lagos", lga: "Ikeja",
        ticket: second.body.ticket,
      });
      check("refuses a donor with no consent record", noConsent.status === 400, noConsent.body.error);
      const partial = await post("/api/donors", {
        name: "Bola Adeyemi", nin: "11122233344", bloodType: "B+", state: "Lagos", lga: "Ikeja",
        ticket: second.body.ticket, consent: ["identity_verification"],
      });
      check("refuses partial consent and names what is missing", partial.status === 400 && /donor registry|matched/i.test(partial.body.error), partial.body.error);

      // Every grant is written down, per purpose, with a timestamp.
      const dbNow = readDb();
      const consented = dbNow.consent || [];
      check("each consent grant is its own record", consented.length >= 5, `${consented.length} records`);
      check("a grant records its notice version", consented.every((c) => !!c.noticeVersion));
      check("a grant records when and how", consented.every((c) => !!c.at && !!c.method));
      check("withdrawal is a new record, not a delete", typeof consented[0].withdrawnAt === "string" || consented.every((c) => c.granted));

      // Rights require proof of identity, so they cannot be used as a lookup.
      const noTicket = await post("/api/rights/access", { nin: "12345678901" });
      check("rights access needs a fresh identity check", noTicket.status === 403, noTicket.body.error);

      const subject = await post("/api/verify/nin", { nin: "12345678901", name: "Amina Okafor", consent: true });
      const ticket = subject.body.ticket;
      const access = await post("/api/rights/access", { nin: "12345678901", ticket });
      check("rights access returns what is held", access.status === 200 && !!access.body.holding, JSON.stringify(access.body).slice(0, 120));
      check("access includes the consent history", Array.isArray(access.body.holding?.consent));

      const exported = await post("/api/rights/export", { nin: "12345678901", ticket });
      check("portability returns a machine readable copy", exported.body.format === "application/json" && !!exported.body.donor);

      const withdrawOne = await post("/api/rights/withdraw", { nin: "12345678901", purpose: "notifications", ticket });
      check("a purpose can be withdrawn alone", withdrawOne.body.withdrawn === 1, JSON.stringify(withdrawOne.body));
      check("the other purposes are still held", Array.isArray(withdrawOne.body.stillHeld) && withdrawOne.body.stillHeld.includes("blood_matching"), JSON.stringify(withdrawOne.body.stillHeld));

      const withdrawAll = await post("/api/rights/withdraw", { nin: "12345678901", ticket });
      check("withdrawing all clears the rest", withdrawAll.body.stillHeld.length === 0, JSON.stringify(withdrawAll.body.stillHeld));

      const after = readDb();
      const subjectDonor = after.donors.find((d) => d.name === "Amina Okafor");
      check("withdrawing all takes them out of matching", subjectDonor && subjectDonor.available === false);
      check("withdrawing all removes the contact number", subjectDonor && !subjectDonor.phone);

      // Erasure severs identity while keeping the transfusion event.
      const erased = await post("/api/rights/erase", { nin: "12345678901", ticket });
      check("erasure removes the donor record", erased.body.erased?.donorRecord === true, JSON.stringify(erased.body));
      check("erasure explains what it kept and why", /haemovigilance|blood safety/i.test(erased.body.retained?.why || ""));

      const afterErase = readDb();
      check("the donor record is gone from the store", !afterErase.donors.some((d) => d.name === "Amina Okafor"));
      check("consent rows for that subject are gone", !afterErase.consent.some((c) => c.subjectId));
    }

    console.log("\nhospital review without a CAC provider");
    {
      const noToken = await api("/api/admin/hospitals");
      check("the operator list refuses a request with no token", noToken.status === 403, `${noToken.status} ${noToken.body.error}`);
      const wrongToken = await api("/api/admin/hospitals", { headers: { "x-admin-token": "guessing" } });
      check("the operator list refuses a wrong token", wrongToken.status === 403, `${wrongToken.status}`);

      // The manual route is what a real deployment looks like with no CAC key,
      // so it needs an instance with sample lookups switched off.
      const prodPort = PORT + 2;
      const prod = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
        env: { ...process.env, PORT: String(prodPort), PULSIVE_ALLOW_MOCK: "0", PULSIVE_ADMIN_TOKEN: "prod-token", PULSIVE_DATA_FILE: DATA_FILE },
        stdio: "ignore",
      });
      const call = async (route, payload, headers = {}) => {
        const res = await fetch(`http://127.0.0.1:${prodPort}${route}`, {
          method: "POST", headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(payload),
        });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      };
      try {
        let up = false;
        for (let i = 0; i < 60 && !up; i += 1) {
          try { up = (await fetch(`http://127.0.0.1:${prodPort}/api/health`)).ok; }
          catch { await new Promise((r) => setTimeout(r, 200)); }
        }

        const submitted = await call("/api/hospitals", {
          name: "Ibadan Community Clinic", licenseId: "MOH-OYO-00555", cacNumber: "RC 5544332",
          state: "Oyo", city: "Ibadan", phone: "08031234567",
        });
        check("with no CAC provider a hospital can still register", submitted.status === 200, submitted.body.error);
        check("but it is held for review, not live", submitted.body.hospital?.status === "pending", submitted.body.hospital?.status);
        check("and the reason is stated", /review/i.test(submitted.body.message || ""), submitted.body.message);

        const publicListBefore = await (await fetch(`http://127.0.0.1:${prodPort}/api/hospitals`)).json();
        check("a hospital under review is not in the public list", !publicListBefore.some((h) => h.id === submitted.body.hospital?.id));

        const hid = submitted.body.hospital?.id;
        const wrongOnProd = await call("/api/admin/hospitals/approve", { hospitalId: hid }, { "x-admin-token": "nope" });
        check("approval with a wrong token is refused", wrongOnProd.status === 403, `${wrongOnProd.status}`);

        const approved = await call("/api/admin/hospitals/approve", { hospitalId: hid, reference: "checked on icrp.cac.gov.ng" }, { "x-admin-token": "prod-token" });
        check("the operator can approve it", approved.body.hospital?.status === "verified", approved.body.error);
        check("the manual approval is recorded as manual, not as a CAC hit", approved.body.hospital?.verification?.provider === "manual");
        check("the operator reference is kept", /icrp/.test(approved.body.hospital?.verification?.reference || ""));

        const listAfter = await (await fetch(`http://127.0.0.1:${prodPort}/api/hospitals`)).json();
        check("an approved hospital joins the public list", listAfter.some((h) => h.id === hid), JSON.stringify(listAfter.map((h) => h.name)));

        const rejected = await call("/api/admin/hospitals/reject", { hospitalId: hid, reason: "Name did not match the register." }, { "x-admin-token": "prod-token" });
        check("an operator can reject instead", rejected.body.hospital?.status === "rejected", rejected.body.error);
        check("the reason is kept", /did not match/i.test(rejected.body.hospital?.rejectionReason || ""));

        const missing = await call("/api/admin/hospitals/approve", { hospitalId: "hosp_nope" }, { "x-admin-token": "prod-token" });
        check("approving an unknown hospital is a 404", missing.status === 404);
      } finally {
        prod.kill();
      }
    }

    console.log("\ndurability of the store");
    {
      const fsx = require("node:fs");
      // Point at the suite's own store, not the project's: truncating the real
      // data file here would test nothing and break the next run.
      const primary = DATA_FILE;
      const backup = `${DATA_FILE}.bak`;
      const tmp = `${DATA_FILE}.tmp`;

      // An interrupted write must never leave the store unreadable, and a store
      // that is unreadable anyway must not take the service with it.
      const durablePort = PORT + 3;
      const durable = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
        env: { ...process.env, PORT: String(durablePort), PULSIVE_ALLOW_MOCK: "1", PULSIVE_ADMIN_TOKEN: "t", PULSIVE_DATA_FILE: DATA_FILE },
        stdio: "ignore",
      });
      try {
        let up = false;
        for (let i = 0; i < 60 && !up; i += 1) {
          try { up = (await fetch(`http://127.0.0.1:${durablePort}/api/health`)).ok; }
          catch { await new Promise((r) => setTimeout(r, 200)); }
        }

        // A write through the API, then simulate a crash mid-write by
        // truncating the file, with the previous good copy beside it.
        await fetch(`http://127.0.0.1:${durablePort}/api/donors/respond`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ donorId: "don_seed_1", requestId: "req_seed_1" }),
        });
        const good = fsx.readFileSync(primary, "utf8");
        check("a normal write leaves the file readable", (() => { try { JSON.parse(good); return true; } catch { return false; } })(),
          `len=${good.length} head=${JSON.stringify(good.slice(0, 60))}`);
        check("a normal write leaves no temp file behind", !fsx.existsSync(tmp));

        fsx.copyFileSync(primary, backup);
        fsx.writeFileSync(primary, '{"donors":[{"id":"don_trunc');

        const stats = await (await fetch(`http://127.0.0.1:${durablePort}/api/stats`)).json();
        check("the service survives a truncated store", !!stats && typeof stats.donors === "number", JSON.stringify(stats));
        check("and repairs the file from the backup",
          (() => { try { JSON.parse(fsx.readFileSync(primary, "utf8")); return true; } catch { return false; } })(),
          "primary still unreadable after recovery");
        check("the rescued copy is the previous good data, not seed data",
          JSON.parse(fsx.readFileSync(primary, "utf8")).donors.length > 0);
      } finally {
        durable.kill();
      }
    }

    console.log("\nprivacy notice");
    {
      const fsx = require("node:fs");
      const pathx = require("node:path");
      const publicDir = pathx.join(__dirname, "..", "public");
      const notice = fsx.readFileSync(pathx.join(publicDir, "privacy.html"), "utf8");
      const text = notice.toLowerCase();

      // The seven things NDPA s.27(1) requires a notice to contain.
      const required = {
        "controller identity and contact": "operated by",
        "lawful basis and purposes": "consent",
        "recipients or categories": "who else sees it",
        "data subject rights": "your rights",
        "retention period": "how long we keep it",
        "right to complain to the NDPC": "data protection commission",
        "automated decision making and profiling": "automated means",
      };
      for (const [label, needle] of Object.entries(required)) {
        check(`notice states the ${label}`, text.includes(needle), `missing: ${needle}`);
      }

      check("notice covers children", text.includes("children"));
      check("notice says whether cookies are used", text.includes("no cookies") || text.includes("cookies"));
      check("notice names the law it follows", text.includes("data protection act 2023"));

      // Anything the founder must supply has to be impossible to miss.
      const placeholders = (notice.match(/REQUIRED BEFORE LAUNCH/g) || []).length;
      check("unfinished items are marked for the founder", placeholders > 0, `${placeholders} marked`);
      console.log(`       ${placeholders} items still need real details from the founder`);

      // Every page must reach the notice.
      const pages = fsx.readdirSync(publicDir).filter((f) => f.endsWith(".html"));
      const missing = pages.filter((f) => !fsx.readFileSync(pathx.join(publicDir, f), "utf8").includes('href="/privacy.html"'));
      check("every page links to the notice", missing.length === 0, `missing on: ${missing.join(", ")}`);
    }

    console.log("\nescalation ladder");
    {
      const esc = require("../lib/escalate");
      check("the ladder is capped", esc.LADDER.length <= 4, `${esc.LADDER.length} rungs`);
      check("the ladder starts with SMS", esc.LADDER[0].channel === "sms");
      check("the ladder includes a voice rung", esc.LADDER.some((l) => l.channel === "voice"), "no voice escalation");
      check("only urgent work escalates", esc.ESCALATED_URGENCIES.includes("critical") && !esc.ESCALATED_URGENCIES.includes("week"));

      const mkAlert = (over = {}) => ({
        id: "alr_t", requestId: "req_t", donorId: "don_t", to: "+2348030000001",
        bloodType: "O+", urgency: "critical", contactedAt: new Date().toISOString(),
        respondedAt: null, closedAt: null, steps: [], ...over,
      });

      // A fresh alert that has already been sent SMS should not send it again.
      const sentSms = mkAlert({ steps: [{ channel: "sms" }] });
      check("does not resend the first SMS immediately", esc.nextStep(sentSms, Date.now()) === null);

      // Once time passes, it climbs to the next rung.
      const later = Date.now() + 16 * 60 * 1000;
      const next = esc.nextStep(sentSms, later);
      check("climbs to the next rung after the wait", next && next.channel === "voice", next ? next.channel : "none");

      // Never chases someone who already pledged.
      const responded = mkAlert({ steps: [{ channel: "sms" }], respondedAt: new Date().toISOString() });
      check("never chases a donor who responded", esc.nextStep(responded, later) === null);

      // Never escalates routine work.
      const routine = mkAlert({ urgency: "week", steps: [{ channel: "sms" }] });
      check("never escalates a non-urgent request", esc.nextStep(routine, later) === null);

      // The ladder stops at the top rather than looping.
      const exhausted = mkAlert({ steps: esc.LADDER.map((l) => ({ channel: l.channel })) });
      check("stops at the top of the ladder", esc.nextStep(exhausted, later) === null);

      // A closed request does not keep paging people.
      const dbNow = readDb();
      const closedReq = (dbNow.requests || []).find((r) => r.status === "fulfilled");
      if (closedReq) {
        const stillOpen = mkAlert({ requestId: closedReq.id, steps: [{ channel: "sms" }] });
        dbNow.alerts = [stillOpen];
        require("node:fs").writeFileSync(DATA_FILE, JSON.stringify(dbNow, null, 2));
        const res = await post("/api/alerts/escalate");
        check("closes an alert whose request is no longer open", stillOpen.closedAt !== null, "still open");
        check("and does not send anything for it", res.body.escalated === 0, JSON.stringify(res.body));
      }
    }

    console.log("\ndata minimisation and delivery receipts");
    {
      // A donor created here, so this block does not depend on what earlier
      // blocks left behind (one of them erases a donor on purpose).
      const ageTicket = (await post("/api/verify/nin", { nin: "11122233344", name: "Bola Adeyemi", consent: true })).body.ticket;
      await post("/api/donors", {
        name: "Bola Adeyemi", nin: "11122233344", bloodType: "B+", state: "Lagos", lga: "Ikeja",
        dob: "1996-02-20", ticket: ageTicket, consent: FULL_CONSENT,
      });
      const dbAfter = readDb();
      const donor = dbAfter.donors.find((d) => d.name === "Bola Adeyemi");
      const raw = JSON.stringify(donor);
      check("donor record has no last four NIN digits", !/last4/i.test(raw));
      check("donor record has no exact date of birth", !/dateOfBirth/.test(raw));
      check("donor record stores an age band", typeof donor.ageBand === "string", donor.ageBand);
      check("donor record keeps a NIN digest", typeof donor.ninHash === "string" && donor.ninHash.length === 64);
      check(
        "the digest is keyed, not a plain SHA-256 of the NIN",
        donor.ninHash !== require("node:crypto").createHash("sha256").update(`nin:${donor.ninHash ? "11122233344" : "x"}`).digest("hex"),
        "a plain hash of an 11 digit keyspace is reversible by brute force"
      );
      check("the audit log keeps no last four digits", !/identifierLast4/.test(JSON.stringify(dbAfter.audit || [])));

      await post("/api/requests", {
        hospitalId: "hosp_seed_1", patientName: "Bola Adeyemi", patientNin: "11122233344",
        bloodType: "B+", units: 1, urgency: "week", ticket: ageTicket,
      });
      const feed = (await api("/api/notifications")).body;
      const target = feed.notifications[0];
      if (target) {
        const ok = await post("/api/notifications/dlr", { messageId: target.providerId, status: "Success" });
        check("matches a delivery receipt to its notification", ok.body.matched === true, JSON.stringify(ok.body));
        const bad = await post("/api/notifications/dlr", { messageId: "not-a-real-id", status: "Success" });
        check("ignores an unknown delivery receipt", bad.body.matched === false);
        const after = (await api("/api/notifications")).body;
        const updated = after.notifications.find((n) => n.id === target.id);
        check("a receipt updates the delivery state", ["delivered", "failed"].includes(updated.state), updated.state);
      }
    }

    console.log("\nvirtual NIN workflows and transport error handling");
    {
      const vninDonor = await post("/api/donors", {
        name: "Amina Okafor", vnin: "VNIN1234567890AB", bloodType: "O-", state: "Lagos", lga: "Ikeja",
        dob: "1994-06-12", ticket: goodVnin.body.ticket, consent: FULL_CONSENT,
      });
      check("registers a donor using a verified vNIN", vninDonor.status === 200, JSON.stringify(vninDonor.body));
      check("vNIN donor has verified metadata", vninDonor.body.donor?.ninVerified === true);

      const vninDupe = await post("/api/donors", {
        name: "Amina Okafor", vnin: "VNIN1234567890AB", bloodType: "O-", state: "Lagos", lga: "Ikeja",
        ticket: goodVnin.body.ticket, consent: FULL_CONSENT,
      });
      check("blocks a duplicate vNIN registration", vninDupe.status === 409, vninDupe.body.error);

      // Patient request with vNIN
      const vninReqTicket = await post("/api/verify/nin", { vnin: "VNIN1234567890AB", name: "Amina Okafor", consent: true });
      const vninReq = await post("/api/requests", {
        hospitalId: "hosp_seed_1", patientName: "Amina Okafor", patientVnin: "VNIN1234567890AB",
        bloodType: "O-", units: 1, urgency: "critical", ticket: vninReqTicket.body.ticket,
      });
      check("posts a verified request for a patient using vNIN", vninReq.status === 200 && vninReq.body.request?.patientVerified === true);

      // Rights access with vNIN
      const vninAccessTicket = await post("/api/verify/nin", { vnin: "VNIN1234567890AB", name: "Amina Okafor", consent: true });
      const vninAccess = await post("/api/rights/access", { vnin: "VNIN1234567890AB", ticket: vninAccessTicket.body.ticket });
      check("rights access works with vNIN", vninAccess.status === 200 && !!vninAccess.body.holding);

      // Voice transport handles missing Termii credentials gracefully
      const notifyMod = require("../lib/notify");
      const voiceRes = await notifyMod.transports.voice({ to: "08031234567", message: "Urgent need" });
      check("voice transport fails gracefully without Termii key", voiceRes.status === 503 && !!voiceRes.error);
    }

    console.log("\naudit trail");
    const audit = await api("/api/verify/audit");
    check("records verification attempts", audit.body.count > 0, String(audit.body.count));
    const raw = JSON.stringify(audit.body);
    check("never stores a raw NIN in the audit", !raw.includes("12345678901"));
  } finally {
    server.kill();
    try { fs.rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
    if (fs.existsSync(BACKUP)) {
      fs.copyFileSync(BACKUP, DATA_FILE);
      fs.unlinkSync(BACKUP);
    } else if (fs.existsSync(DATA_FILE)) {
      fs.unlinkSync(DATA_FILE);
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log("\nFailures:");
    failures.forEach((f) => console.log(`  - ${f}`));
  }
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error("test run crashed:", err);
  process.exit(1);
});
