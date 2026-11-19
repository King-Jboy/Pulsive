/**
 * Pulsive verification layer.
 *
 * Three things get verified, each through a swappable provider:
 *   1. Identity  - NIN or vNIN checked against NIMC data via an aggregator
 *   2. Hospital  - RC number checked against the Corporate Affairs Commission
 *   3. Location  - device GPS reverse geocoded to state / LGA
 *
 * Providers are chosen by env var and every one of them falls back to a
 * deterministic mock so the whole flow runs with zero API keys.
 *
 * Docs for the real providers are in README.md under "Verification".
 */
const crypto = require("node:crypto");

const CONFIG = {
  identityProvider: (process.env.PULSIVE_IDENTITY_PROVIDER || "mock").toLowerCase(),
  cacProvider: (process.env.PULSIVE_CAC_PROVIDER || "mock").toLowerCase(),
  geoProvider: (process.env.PULSIVE_GEO_PROVIDER || "mock").toLowerCase(),
  dojahKey: process.env.DOJAH_SECRET_KEY || "",
  dojahAppId: process.env.DOJAH_APP_ID || "",
  dojahBase: process.env.DOJAH_BASE_URL || "https://sandbox.dojah.io",
  monoKey: process.env.MONO_SECRET_KEY || "",
  verifymeKey: process.env.VERIFYME_API_KEY || "",
  cmbKey: process.env.CHECKMYNINBVN_KEY || "",
  cmbBase: process.env.CHECKMYNINBVN_BASE_URL || "https://checkmyninbvn.com.ng",
  geoapifyKey: process.env.GEOAPIFY_KEY || "",
  googleKey: process.env.GOOGLE_MAPS_KEY || "",
  // Sample lookups are opt-in. Without this the app refuses to verify rather
  // than passing a NIN it never actually checked.
  allowMock: process.env.PULSIVE_ALLOW_MOCK === "1",
  adminToken: process.env.PULSIVE_ADMIN_TOKEN || "",
  ticketSecret: process.env.PULSIVE_TICKET_SECRET || "pulsive-dev-secret-change-me",
  ticketTtlMs: 15 * 60 * 1000,
};

/* ------------------------------------------------------- name matching --- */

/** Strip diacritics/punctuation and reduce to comparable tokens. */
function normaliseName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

const NICKNAMES = {
  CHUKWU: ["CHUKWUEZE", "CHUKWUJI", "CHUKWUKA"],
  SEGE: ["SEGUN"],
  SEGUN: ["SEGE"],
  KUNLE: ["OLAKUNLE"],
  JAY: ["OLUWASEUN", "OLUJAY"],
  GBENGA: ["OLUWASEUN"],
  YEMI: ["OLUWASEYI", "ADEYEMI"],
  KEMI: ["OLUWASEYI"],
  NENE: ["CHINECHERE"],
  IFE: ["OLUWASEUN"],
};

/** Expand a token with known Nigerian nickname variants, both directions:
 *  someone registered as TUNDE may type OLUATUNDE, and vice versa. */
const REVERSE_NICKNAMES = (() => {
  const reverse = {};
  for (const [k, values] of Object.entries(NICKNAMES)) {
    values.forEach((v) => {
      reverse[v] = reverse[v] || [];
      if (!reverse[v].includes(k)) reverse[v].push(k);
    });
  }
  return reverse;
})();

function variants(token) {
  const out = new Set([token]);
  (NICKNAMES[token] || []).forEach((v) => out.add(v));
  (REVERSE_NICKNAMES[token] || []).forEach((v) => out.add(v));
  return out;
}

/** Levenshtein distance, capped for short name tokens. */
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length || !b.length) return Math.max(a.length, b.length);
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = row;
  }
  return prev[b.length];
}

function tokenSimilarity(a, b) {
  if (a === b) return 1;
  const d = levenshtein(a, b);
  const longest = Math.max(a.length, b.length);
  if (longest < 4) return a === b ? 1 : 0;
  return Math.max(0, 1 - d / longest);
}

/** Expand each token into itself plus known nickname variants. */
const expandTokens = (tokens) => tokens.flatMap((t) => [...variants(t)]);

/**
 * Compare the name the user typed with the name on the identity record.
 * Order-independent, nickname-aware, tolerant of one typo per token.
 * Returns { score, matched, unmatched, missing }.
 */
function compareNames(entered, registered) {
  const a = expandTokens(normaliseName(entered));
  const b = expandTokens(normaliseName(registered));
  if (!a.length || !b.length) return { score: 0, matched: [], unmatched: [], missing: [] };

  const matched = [];
  const pool = [...b];
  for (const token of a) {
    let bestIdx = -1;
    let bestScore = 0;
    pool.forEach((candidate, i) => {
      const s = tokenSimilarity(token, candidate);
      if (s > bestScore) {
        bestScore = s;
        bestIdx = i;
      }
    });
    if (bestScore >= 0.75 && bestIdx >= 0) {
      matched.push({ token, matchedWith: pool[bestIdx], score: Number(bestScore.toFixed(2)) });
      pool.splice(bestIdx, 1);
    }
  }
  const score = matched.reduce((s, m) => s + m.score, 0) / a.length;
  return {
    score: Number(score.toFixed(2)),
    matched,
    unmatched: a.filter((t) => !matched.some((m) => m.token === t)),
    missing: pool,
  };
}

/** Compare dates allowing common Nigerian formats (1994-06-12, 12/06/1994, "12 June 1994"). */
function compareDates(entered, registered) {
  const parse = (v) => {
    if (!v) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    const s = String(v).trim();
    let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
    m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    m = s.match(/^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/i);
    if (m) {
      const mi = MONTHS.indexOf(m[2].toLowerCase());
      if (mi >= 0) return `${m[3]}-${String(mi + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  };
  const a = parse(entered);
  const b = parse(registered);
  if (!a || !b) return { match: null, entered: a, registered: b };
  return { match: a === b, entered: a, registered: b };
}

/** Compare two Nigerian phone numbers on the last 10 digits (ignores 0803 vs +234803). */
function comparePhones(entered, registered) {
  const digits = (v) => String(v || "").replace(/\D/g, "");
  const a = digits(entered);
  const b = digits(registered);
  if (!a || !b) return { match: null, entered: a || null, registered: b || null };
  const tailA = a.slice(-10);
  const tailB = b.slice(-10);
  return { match: tailA === tailB, entered: tailA, registered: tailB };
}

/* ---------------------------------------------------- identity formats --- */

const isRawNin = (v) => /^\d{11}$/.test(String(v || "").replace(/\D/g, "")) && String(v).replace(/\D/g, "").length === 11;
/** vNIN: 16-char alphanumeric token issued by NIMC, valid 72 hours. */
const isVNin = (v) => /^[A-Z0-9]{16}$/i.test(String(v || "").trim());

/* ---------------------------------------------------- phone validation --- */

/**
 * Nigerian mobile numbers.
 *
 * Hard rule: a mobile number is 11 digits starting 0 (0803 123 4567), or the
 * same in international form (+234 803 123 4567, 13 digits). The 0800-0809 and
 * 0810-0819 ranges are the mobile NDC blocks, so anything else is not a mobile.
 *
 * The operator lookup is informational only, taken from the NCC Mobile Number
 * Allocation Table (as at December 2023). An unlisted prefix is NOT rejected:
 * refusing a real donor because the table is out of date would be worse than
 * saying "unlisted", and the NCC table is dated.
 *
 * Source: https://ncc.gov.ng/operators/mobile-number-allocation-table
 */
const NIGERIAN_OPERATORS = {
  MTN: ["0703", "0704", "0706", "0707", "0803", "0806", "0810", "0813", "0814", "0816", "0903", "0906", "0913", "0916"],
  Airtel: ["0701", "0708", "0802", "0808", "0812", "0901", "0902", "0904", "0907", "0911", "0912"],
  Glo: ["0705", "0805", "0807", "0811", "0815", "0905", "0915"],
  "9mobile": ["0702", "0809", "0817", "0818", "0908", "0909"],
  Smile: ["0702"],
  "M-Tel": ["0804"],
  MAFAB: ["0801"],
};

const MOBILE_RANGES = /^(?:080|081|070|090)/;

function operatorFor(prefix) {
  const hit = Object.entries(NIGERIAN_OPERATORS).find(([, list]) => list.includes(prefix));
  return hit ? hit[0] : null;
}

/** Returns { ok, e164, local, operator } for a Nigerian mobile number. */
function parseNigerianPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return { ok: false, reason: "Phone number is required." };

  let local = digits;
  if (local.startsWith("234")) local = `0${local.slice(3)}`;

  if (local.length !== 11 || !MOBILE_RANGES.test(local)) {
    return { ok: false, reason: "Enter a Nigerian mobile number, like 0803 000 0000." };
  }
  // 0800 is reserved for value-added special number services, not mobiles.
  if (local.startsWith("0800")) {
    return { ok: false, reason: "0800 is a special service number, not a mobile line." };
  }
  return {
    ok: true,
    local,
    e164: `+234${local.slice(1)}`,
    operator: operatorFor(local.slice(0, 4)),
  };
}

/* ------------------------------------------------------------- adapters --- */

const mockIdentities = {
  "12345678901": { firstName: "AMINA", lastName: "OKAFOR", otherNames: "CHIOMA", dob: "1994-06-12", gender: "F", phone: "08031234567", address: "12 Sandbox District, Tech Zone, Ikeja", state: "Lagos", lga: "Ikeja" },
  "70123456789": { firstName: "JANE", lastName: "DOE", otherNames: "", dob: "1988-03-04", gender: "F", phone: "08030000000", address: "1 Test Street", state: "Lagos", lga: "Ikeja" },
  "98765432109": { firstName: "CHUKWUEMEKA", lastName: "EZE", otherNames: "CHIDIEBUE", dob: "1979-11-30", gender: "M", phone: "08055550000", address: "Plot 3 Sandbox Boulevard, Victoria Island", state: "Lagos", lga: "Ikorodu" },
  "11122233344": { firstName: "BOLA", lastName: "ADEYEMI", otherNames: "AYODELE", dob: "1996-02-20", gender: "M", phone: "08099998888", address: "5 Sandbox District, Tech Zone, Ikeja", state: "Lagos", lga: "Ikeja" },
};

const V_NIN_TEST_TOKEN = "VNIN1234567890AB";

const adapters = {
  mock: {
    async verifyIdentity({ nin, vnin }) {
      if (vnin) {
        if (String(vnin).toUpperCase() !== V_NIN_TEST_TOKEN) {
          return { verified: false, reason: "This virtual NIN was not issued by NIMC, or it has expired." };
        }
        return {
          verified: true,
          reference: `MOCK-VNIN-${Date.now()}`,
          firstName: "AMINA", lastName: "OKAFOR", otherNames: "CHIOMA",
          dob: "1994-06-12", gender: "F", phone: "08031234567",
          address: "12 Sandbox District, Tech Zone, Ikeja", state: "Lagos", lga: "Ikeja",
        };
      }
      const digits = String(nin || "").replace(/\D/g, "");
      const record = mockIdentities[digits];
      if (!record) {
        return { verified: false, reason: "No identity record found for that NIN." };
      }
      return { verified: true, reference: `MOCK-NIN-${Date.now()}`, ...record };
    },
  },

  dojah: {
    async verifyIdentity({ nin, vnin }) {
      const url = new URL(`${CONFIG.dojahBase}/api/v1/kyc/nin/advance`);
      url.searchParams.set("nin", vnin || nin);
      const res = await fetch(url, {
        headers: { AppId: CONFIG.dojahAppId, Authorization: CONFIG.dojahKey },
      });
      if (!res.ok) return { verified: false, reason: `Dojah responded ${res.status}.` };
      const body = await res.json();
      const e = body.entity || body;
      if (!e || (!e.firstname && !e.firstName)) {
        return { verified: false, reason: "Dojah found no matching NIN." };
      }
      return {
        verified: true,
        reference: body.reference || `DOJAH-${Date.now()}`,
        firstName: e.firstname || e.firstName,
        lastName: e.surname || e.lastName,
        otherNames: e.othername || e.otherNames || "",
        dob: e.date_of_birth || e.dateOfBirth || null,
        gender: e.gender || null,
        phone: e.phone || e.phone_number || null,
        address: e.residential_address || e.address || null,
        state: e.state || null,
        lga: e.lga || null,
      };
    },
  },

  mono: {
    async verifyIdentity({ nin, vnin }) {
      if (vnin) return { verified: false, reason: "Mono does not support virtual NIN verification." };
      const res = await fetch("https://api.withmono.com/v3/lookup/nin", {
        method: "POST",
        headers: { "Content-Type": "application/json", "mono-sec-key": CONFIG.monoKey },
        body: JSON.stringify({ nin }),
      });
      if (!res.ok) return { verified: false, reason: `Mono responded ${res.status}.` };
      const e = (await res.json()) || {};
      return {
        verified: true,
        reference: `MONO-${Date.now()}`,
        firstName: e.first_name,
        lastName: e.last_name,
        otherNames: e.middle_name || "",
        dob: e.date_of_birth || null,
        gender: e.gender || null,
        phone: e.phone_number || null,
        address: e.address || null,
        state: null,
        lga: null,
      };
    },
  },

  verifyme: {
    async verifyIdentity({ nin, vnin }) {
      if (vnin) return { verified: false, reason: "VerifyMe does not support virtual NIN verification." };
      const res = await fetch(`https://vapi.verifyme.ng/v1/verifications/identities/nin/${nin}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${CONFIG.verifymeKey}` },
      });
      if (!res.ok) return { verified: false, reason: `VerifyMe responded ${res.status}.` };
      const body = await res.json();
      const d = body.data || body;
      return {
        verified: true,
        reference: d._id || body.reference || `VERIFYME-${Date.now()}`,
        firstName: d.firstname, lastName: d.surname, otherNames: d.othername || "",
        dob: d.date_of_birth || null, gender: d.gender || null,
        phone: d.phone || null, address: d.address || null, state: d.state || null, lga: d.lga || null,
      };
    },
  },

  checkmyninbvn: {
    async verifyIdentity({ nin, vnin }) {
      if (vnin) return { verified: false, reason: "CheckMyNINBVN does not support virtual NIN verification." };
      const res = await fetch(`${CONFIG.cmbBase}/api/nin-verification`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": CONFIG.cmbKey },
        body: JSON.stringify({ nin, consent: true }),
      });
      if (!res.ok) return { verified: false, reason: `CheckMyNINBVN responded ${res.status}.` };
      const d = (await res.json()) || {};
      const e = d.data || d;
      return {
        verified: true,
        reference: e.reference || `CMB-${Date.now()}`,
        firstName: e.firstname, lastName: e.surname, otherNames: e.othername || "",
        dob: e.date_of_birth || null, gender: e.gender || null,
        phone: e.phone || null, address: e.address || null, state: e.state || null, lga: e.lga || null,
      };
    },
  },
};

const cacAdapters = {
  mock: {
    async lookupCompany({ rcNumber }) {
      const rc = String(rcNumber || "").replace(/[^0-9]/g, "");
      if (rc === "1261103") {
        return {
          found: true, rcNumber: "1261103", companyName: "PULSIVE HEALTH TEST HOSPITAL",
          typeOfCompany: "COMPANY", status: "Active", state: "Lagos", city: "Ikeja", lga: "Ikeja",
          address: "12 Sandbox District, Tech Zone, Ikeja", registrationDate: "2011-04-19",
        };
      }
      if (rc === "0000142") {
        return {
          found: true, rcNumber: "0000142", companyName: "SAVANNAH SPECIALIST HOSPITAL",
          typeOfCompany: "COMPANY", status: "Active", state: "Oyo", city: "Ibadan", lga: "Ibadan North",
          address: "1 Medical Way, Ring Road, Ibadan", registrationDate: "1998-08-01",
        };
      }
      return { found: false, reason: `No CAC record for RC ${rcNumber}.` };
    },
  },

  dojah: {
    async lookupCompany({ rcNumber, companyType }) {
      const url = new URL(`${CONFIG.dojahBase}/api/v1/kyc/cac/basic`);
      url.searchParams.set("rc_number", rcNumber);
      url.searchParams.set("company_type", companyType || "COMPANY");
      const res = await fetch(url, { headers: { AppId: CONFIG.dojahAppId, Authorization: CONFIG.dojahKey } });
      if (!res.ok) return { found: false, reason: `Dojah responded ${res.status}.` };
      const e = (await res.json())?.entity || {};
      if (!e.rc_number) return { found: false, reason: "CAC has no record for that RC number." };
      return {
        found: true, rcNumber: e.rc_number, companyName: e.company_name, typeOfCompany: e.type_of_company,
        status: e.status, state: e.state, city: e.city, lga: e.lga, address: e.address,
        registrationDate: e.date_of_registration || null,
      };
    },
  },

  verifyme: {
    async lookupCompany({ rcNumber, companyType }) {
      const res = await fetch("https://vapi.verifyme.ng/v1/verifications/identities/cac", {
        method: "POST",
        headers: { Authorization: `Bearer ${CONFIG.verifymeKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ rcNumber, type: companyType === "BUSINESS_NAME" ? "business" : "limited_company" }),
      });
      if (!res.ok) return { found: false, reason: `VerifyMe responded ${res.status}.` };
      const d = (await res.json())?.data || {};
      if (!d.rcNumber) return { found: false, reason: "CAC has no record for that RC number." };
      return {
        found: true, rcNumber: d.rcNumber, companyName: d.companyName, typeOfCompany: d.companyType,
        status: d.status, state: d.state, city: d.city, lga: d.lga, address: d.headOfficeAddress,
        registrationDate: d.registrationDate || null,
      };
    },
  },
};

/* Major Nigerian cities, used to infer a state when no geocoder key is set. */
const CITY_POINTS = [
  { city: "Lagos", state: "Lagos", lat: 6.5244, lon: 3.3792 },
  { city: "Ikeja", state: "Lagos", lat: 6.6018, lon: 3.3515 },
  { city: "Ibadan", state: "Oyo", lat: 7.3775, lon: 3.947 },
  { city: "Abuja", state: "FCT - Abuja", lat: 9.0765, lon: 7.3986 },
  { city: "Kano", state: "Kano", lat: 12.0022, lon: 8.592 },
  { city: "Port Harcourt", state: "Rivers", lat: 4.8156, lon: 7.0498 },
  { city: "Benin City", state: "Edo", lat: 6.335, lon: 5.6037 },
  { city: "Kaduna", state: "Kaduna", lat: 10.5222, lon: 7.4384 },
  { city: "Enugu", state: "Enugu", lat: 6.4584, lon: 7.5464 },
  { city: "Jos", state: "Plateau", lat: 9.8965, lon: 8.8583 },
  { city: "Ilorin", state: "Kwara", lat: 8.4966, lon: 4.5421 },
  { city: "Abeokuta", state: "Ogun", lat: 7.1475, lon: 3.3619 },
  { city: "Onitsha", state: "Anambra", lat: 6.1442, lon: 6.8453 },
  { city: "Maiduguri", state: "Borno", lat: 11.8311, lon: 13.151 },
  { city: "Zaria", state: "Kaduna", lat: 11.0855, lon: 7.7199 },
  { city: "Sokoto", state: "Sokoto", lat: 13.0059, lon: 5.2476 },
  { city: "Calabar", state: "Cross River", lat: 4.9757, lon: 8.3417 },
  { city: "Uyo", state: "Akwa Ibom", lat: 5.0378, lon: 7.9128 },
  { city: "Akure", state: "Ondo", lat: 7.25, lon: 5.195 },
  { city: "Owerri", state: "Imo", lat: 5.4836, lon: 7.0333 },
  { city: "Katsina", state: "Katsina", lat: 12.9908, lon: 7.6018 },
  { city: "Akobo", state: "Ogun", lat: 6.6, lon: 3.35 },
  { city: "Bauchi", state: "Bauchi", lat: 10.3157, lon: 9.8405 },
];

function haversineKm(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const geoAdapters = {
  mock: {
    async reverseGeocode({ lat, lon }) {
      let best = null;
      for (const p of CITY_POINTS) {
        const d = haversineKm({ lat, lon }, p);
        if (!best || d < best.distanceKm) best = { ...p, distanceKm: d };
      }
      if (!best || best.distanceKm > 120) {
        return { ok: false, reason: "That location is not close to a Nigerian city we recognise." };
      }
      return {
        ok: true, formatted: `${best.city}, ${best.state} State, Nigeria`,
        state: best.state, city: best.city, lga: null,
        confidence: Number((1 - best.distanceKm / 120).toFixed(2)),
        source: "mock-nearest-city",
      };
    },
  },

  geoapify: {
    async reverseGeocode({ lat, lon }) {
      const url = new URL("https://api.geoapify.com/v1/geocode/reverse");
      url.searchParams.set("lat", lat);
      url.searchParams.set("lon", lon);
      url.searchParams.set("format", "json");
      url.searchParams.set("country", "NG");
      url.searchParams.set("apiKey", CONFIG.geoapifyKey);
      const res = await fetch(url);
      if (!res.ok) return { ok: false, reason: `Geoapify responded ${res.status}.` };
      const f = (await res.json())?.features?.[0];
      if (!f) return { ok: false, reason: "No address found for those coordinates." };
      const p = f.properties;
      return {
        ok: true, formatted: p.formatted, state: p.state, city: p.city,
        lga: p.district || p.county || null,
        confidence: p.rank?.confidence ?? null, source: "geoapify",
      };
    },
  },

  google: {
    async reverseGeocode({ lat, lon }) {
      const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
      url.searchParams.set("latlng", `${lat},${lon}`);
      url.searchParams.set("key", CONFIG.googleKey);
      const res = await fetch(url);
      const body = await res.json();
      const comps = body.results?.[0]?.address_components || [];
      const pick = (types) => comps.find((c) => c.types.some((t) => types.includes(t)))?.long_name || null;
      if (!body.results?.length) return { ok: false, reason: "No address found for those coordinates." };
      return {
        ok: true, formatted: body.results[0].formatted_address,
        state: pick(["administrative_area_level_1"]),
        city: pick(["locality", "postal_town"]),
        lga: pick(["administrative_area_level_2", "sublocality_level_1"]),
        confidence: null, source: "google",
      };
    },
  },
};

/* --------------------------------------------------------- public faces --- */

const hasLiveIdentity = () => !!CONFIGURED[CONFIG.identityProvider];
const hasLiveCac = () => !!CONFIGURED_CAC[CONFIG.cacProvider];
const hasLiveGeo = () => !!CONFIGURED_GEO[CONFIG.geoProvider];

/** A provider is only "configured" when the key it needs is actually present. */
const CONFIGURED = {
  mock: false,
  dojah: CONFIG.dojahKey && CONFIG.dojahAppId,
  mono: CONFIG.monoKey,
  verifyme: CONFIG.verifymeKey,
  checkmyninbvn: CONFIG.cmbKey,
};
const CONFIGURED_CAC = { mock: false, dojah: CONFIG.dojahKey && CONFIG.dojahAppId, verifyme: CONFIG.verifymeKey };
const CONFIGURED_GEO = { mock: false, geoapify: CONFIG.geoapifyKey, google: CONFIG.googleKey };

const identityAdapter = () => adapters[CONFIG.identityProvider] || adapters.mock;
const cacAdapter = () => cacAdapters[CONFIG.cacProvider] || cacAdapters.mock;
const geoAdapter = () => geoAdapters[CONFIG.geoProvider] || geoAdapters.mock;

/**
 * Verify an identity and cross-check what the user typed against the record.
 * Raw NINs and vNINs are never stored by the caller; only the reference and
 * the (already hashed) identifier are persisted.
 */
async function verifyIdentity({ nin, vnin, name, dob, phone, consent }) {
  if (consent !== true) return { ok: false, status: 400, error: "Consent is required to check a NIN." };
  if (vnin && !isVNin(vnin)) {
    return { ok: false, status: 400, error: "A virtual NIN is 16 characters, letters and numbers." };
  }
  if (!vnin && !isRawNin(nin)) {
    return { ok: false, status: 400, error: "Enter the 11 digit NIN from your NIMC slip." };
  }

  if (!hasLiveIdentity() && !CONFIG.allowMock) {
    return {
      ok: false,
      status: 503,
      error: "Identity verification is not configured. Set a provider key (see README, Going live), or set PULSIVE_ALLOW_MOCK=1 for local development.",
    };
  }
  const provider = CONFIG.identityProvider;
  let result;
  try {
    result = await identityAdapter().verifyIdentity({ nin, vnin });
  } catch (err) {
    return { ok: false, status: 502, error: `Identity provider unavailable: ${err.message}` };
  }
  if (!result.verified) {
    return { ok: false, status: 404, error: result.reason || "That identity could not be verified." };
  }

  const registeredName = [result.firstName, result.otherNames, result.lastName].filter(Boolean).join(" ");
  const nameCheck = compareNames(name, registeredName);
  const dobCheck = compareDates(dob, result.dob);
  const phoneCheck = comparePhones(phone, result.phone);

  const checks = [
    { field: "name", label: "Name on NIN", match: nameCheck.score >= 0.8, detail: `Similarity ${Math.round(nameCheck.score * 100)}%`, data: nameCheck },
    // match stays null when the user did not supply the field, so an omitted
    // optional detail is never scored as a failure.
    { field: "dob", label: "Date of birth", match: dobCheck.match, detail: dobCheck.match === null ? "Not supplied" : dobCheck.match ? "Matches" : "Does not match", data: dobCheck },
    { field: "phone", label: "Phone number", match: phoneCheck.match, detail: phoneCheck.match === null ? "Not supplied" : phoneCheck.match ? "Matches" : "Differs from the NIN record", data: phoneCheck },
  ];
  const supplied = checks.filter((c) => c.match !== null);
  const passed = supplied.filter((c) => c.match).length;

  return {
    ok: true,
    provider,
    reference: result.reference,
    identity: {
      firstName: result.firstName, lastName: result.lastName, otherNames: result.otherNames || "",
      dob: result.dob, gender: result.gender,
    },
    checks,
    verdict: supplied.length === 0 ? "unverified-details" : passed === supplied.length ? "match" : "mismatch",
    score: supplied.length ? Number((passed / supplied.length).toFixed(2)) : null,
  };
}

async function verifyHospital({ rcNumber, name, licenseId, companyType }) {
  if (!hasLiveCac() && !CONFIG.allowMock) {
    return {
      ok: false,
      status: 503,
      error: "CAC verification is not configured. Set a CAC provider key, or set PULSIVE_ALLOW_MOCK=1 for local development.",
    };
  }
  const provider = CONFIG.cacProvider;
  let result;
  try {
    result = await cacAdapter().lookupCompany({ rcNumber, companyType });
  } catch (err) {
    return { ok: false, status: 502, error: `CAC provider unavailable: ${err.message}` };
  }
  if (!result.found) {
    return { ok: false, status: 404, error: result.reason || "CAC has no record for that RC number." };
  }
  const nameCheck = compareNames(name, result.companyName);
  const active = /active/i.test(result.status || "") && !/inactive|dissolved|revoked/i.test(result.status || "");
  return {
    ok: true,
    provider,
    reference: `CAC-${result.rcNumber}`,
    company: result,
    checks: [
      { field: "name", label: "Hospital name vs CAC record", match: nameCheck.score >= 0.7, detail: `Similarity ${Math.round(nameCheck.score * 100)}%`, data: nameCheck },
      { field: "status", label: "CAC status", match: active, detail: result.status || "unknown" },
      {
        field: "licenseId",
        label: "Health licence format",
        match: /^[A-Za-z]{2,4}-[A-Za-z]{2,4}-\d{4,6}$/.test(String(licenseId || "").trim()),
        detail: String(licenseId || "").trim() ? String(licenseId).trim().toUpperCase() : "Not supplied",
      },
    ],
    verdict: active && nameCheck.score >= 0.7 ? "verified" : "review",
  };
}

/**
 * Turn a device position into a state / LGA, and measure how far it is from a
 * hospital. A donor who says Lagos but is standing in Abuja gets flagged.
 */
async function verifyLocation({ lat, lon, claimedState, hospital, consent }) {
  if (consent !== true) return { ok: false, status: 400, error: "Location consent is required." };
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) {
    return { ok: false, status: 400, error: "Send a valid latitude and longitude." };
  }
  if (la < 3.5 || la > 14.5 || lo < 2.5 || lo > 15) {
    return { ok: false, status: 422, error: "That location is outside Nigeria." };
  }

  if (!hasLiveGeo() && !CONFIG.allowMock) {
    return {
      ok: false,
      status: 503,
      error: "Location resolution is not configured. Set GEOAPIFY_KEY (free tier) or GOOGLE_MAPS_KEY, or set PULSIVE_ALLOW_MOCK=1 for local development.",
    };
  }
  const provider = CONFIG.geoProvider;
  let geo;
  try {
    geo = await geoAdapter().reverseGeocode({ lat: la, lon: lo });
  } catch (err) {
    return { ok: false, status: 502, error: `Geocoder unavailable: ${err.message}` };
  }
  if (!geo.ok) return { ok: false, status: 422, error: geo.reason || "Could not resolve that location." };

  const out = { ok: true, provider, lat: Number(la), lon: Number(lo), location: geo, at: new Date().toISOString() };

  if (claimedState) {
    const a = String(claimedState).toLowerCase();
    const b = String(geo.state || "").toLowerCase();
    out.stateMatches = a === b || a.includes(b) || b.includes(a);
    if (!out.stateMatches) {
      out.warning = `You selected ${claimedState} but your device is in ${geo.state || "another state"}.`;
    }
  }

  if (hospital && hospital.lat && hospital.lon) {
    const km = haversineKm({ lat: la, lon: lo }, { lat: Number(hospital.lat), lon: Number(hospital.lon) });
    out.distanceKm = Number(km.toFixed(1));
    out.withinReach = km <= 50;
    if (!out.withinReach) {
      out.warning = out.warning
        ? `${out.warning} You are ${out.distanceKm} km from ${hospital.name}.`
        : `You are ${out.distanceKm} km from ${hospital.name}.`;
    }
  }
  return out;
}

/* ------------------------------------------------------------- tickets --- */

function signTicket(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", CONFIG.ticketSecret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function readTicket(ticket) {
  if (!ticket || typeof ticket !== "string" || !ticket.includes(".")) return null;
  const [body, sig] = ticket.split(".");
  const expected = crypto.createHmac("sha256", CONFIG.ticketSecret).update(body).digest("base64url");
  const a = Buffer.from(sig || "");
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (Date.now() - payload.iat > CONFIG.ticketTtlMs) return null;
  return payload;
}

const issueTicket = (kind, data) => signTicket({ kind, iat: Date.now(), ...data });

/* ----------------------------------------------------------- rate limit --- */

const attempts = new Map();
/** Paid NIN APIs are billed per lookup, so cap checks per identifier per hour. */
function rateLimit(key, max = Number(process.env.PULSIVE_RATE_LIMIT || 5), windowMs = 60 * 60 * 1000) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  attempts.set(key, list);
  return { allowed: list.length <= max, remaining: Math.max(0, max - list.length) };
}

function config() {
  return {
    allowMock: CONFIG.allowMock,
    identity: {
      provider: CONFIG.identityProvider,
      configured: !!hasLiveIdentity(),
      live: !!hasLiveIdentity(),
      acceptsRawNin: true,
      acceptsVNin: ["mock", "dojah"].includes(CONFIG.identityProvider),
      note: "NIMC's own Verification Service needs an approved VPN integration. We use an aggregator that holds NIMC access, and fall back to a mock when no key is set.",
    },
    cac: { provider: CONFIG.cacProvider, configured: !!hasLiveCac(), live: !!hasLiveCac() },
    geo: { provider: CONFIG.geoProvider, configured: !!hasLiveGeo(), live: !!hasLiveGeo() },
  };
}

module.exports = {
  CONFIG,
  config,
  verifyIdentity,
  verifyHospital,
  verifyLocation,
  compareNames,
  compareDates,
  comparePhones,
  normaliseName,
  haversineKm,
  isRawNin,
  isVNin,
  issueTicket,
  readTicket,
  rateLimit,
  parseNigerianPhone,
  hasLiveIdentity,
  hasLiveCac,
  hasLiveGeo,
  CITY_POINTS,
};
