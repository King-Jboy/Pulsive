/**
 * Prisma store. SQLite locally, Postgres when DATABASE_URL is a postgres URL
 * and the client was generated for that provider.
 *
 * The snapshot row is what the API mutates. The other tables are a normalised
 * mirror (donors, facilities, requests, OTP hashes) so the data is queryable
 * and so a raw NIN never has a column to live in.
 */
const { execSync } = require("node:child_process");
const path = require("node:path");

let prisma = null;
let mem = null;
let ready = null;

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function mapDonor(d) {
  return {
    id: String(d.id),
    name: String(d.name || ""),
    bloodType: String(d.bloodType || ""),
    state: String(d.state || ""),
    lga: String(d.lga || ""),
    phone: d.phone || null,
    email: d.email || null,
    ninHash: String(d.ninHash || ""),
    ninVerified: Boolean(d.ninVerified),
    phoneVerified: Boolean(d.phoneVerified),
    available: d.available !== false,
    donations: Number(d.donations) || 0,
    lastDonationAt: d.lastDonationAt || null,
    lat: num(d.lat),
    lon: num(d.lon),
    createdAt: String(d.createdAt || new Date().toISOString()),
    payload: JSON.stringify(d),
  };
}

function mapHospital(h) {
  return {
    id: String(h.id),
    name: String(h.name || ""),
    licenseId: String(h.licenseId || ""),
    cacNumber: String(h.cacNumber || ""),
    state: String(h.state || ""),
    status: String(h.status || "pending"),
    lat: num(h.lat),
    lon: num(h.lon),
    createdAt: String(h.createdAt || new Date().toISOString()),
    payload: JSON.stringify(h),
  };
}

function mapRequest(r) {
  return {
    id: String(r.id),
    hospitalId: String(r.hospitalId || ""),
    bloodType: String(r.bloodType || ""),
    urgency: String(r.urgency || ""),
    status: String(r.status || "open"),
    units: Number(r.units) || 0,
    unitsFulfilled: Number(r.unitsFulfilled) || 0,
    state: String(r.state || ""),
    createdAt: String(r.createdAt || new Date().toISOString()),
    payload: JSON.stringify(r),
  };
}

function mapOtp(o) {
  return {
    id: String(o.id),
    phone: String(o.phone || ""),
    purpose: String(o.purpose || ""),
    codeHash: String(o.codeHash || ""),
    expiresAt: String(o.expiresAt || ""),
    attempts: Number(o.attempts) || 0,
    consumedAt: o.consumedAt || null,
    createdAt: String(o.createdAt || new Date().toISOString()),
  };
}

async function ensureSchema() {
  const postgres = /^postgres(ql)?:/i.test(process.env.DATABASE_URL || "");
  const flag = postgres ? "" : " --accept-data-loss";
  execSync(`npx prisma db push --skip-generate${flag}`, {
    cwd: path.join(__dirname, ".."),
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function tablesReady() {
  try {
    await prisma.snapshot.findFirst({ select: { id: true } });
    return true;
  } catch {
    return false;
  }
}

async function persist(db) {
  const body = JSON.stringify(db);
  const donors = (db.donors || []).map(mapDonor);
  const hospitals = (db.hospitals || []).map(mapHospital);
  const requests = (db.requests || []).map(mapRequest);
  const otps = (db.otps || []).map(mapOtp);
  await prisma.$transaction(async (tx) => {
    await tx.snapshot.upsert({
      where: { id: "main" },
      create: { id: "main", body },
      update: { body },
    });
    await tx.donor.deleteMany();
    if (donors.length) await tx.donor.createMany({ data: donors });
    await tx.hospital.deleteMany();
    if (hospitals.length) await tx.hospital.createMany({ data: hospitals });
    await tx.bloodRequest.deleteMany();
    if (requests.length) await tx.bloodRequest.createMany({ data: requests });
    await tx.otpChallenge.deleteMany();
    if (otps.length) await tx.otpChallenge.createMany({ data: otps });
  });
}

async function init(seedFn) {
  if (ready) return ready;
  ready = (async () => {
    const { PrismaClient } = require("@prisma/client");
    prisma = new PrismaClient();
    await prisma.$connect();
    if (!(await tablesReady())) {
      await ensureSchema();
      await prisma.$disconnect();
      prisma = new PrismaClient();
      await prisma.$connect();
    }
    const snap = await prisma.snapshot.findUnique({ where: { id: "main" } });
    if (!snap) {
      mem = seedFn();
      await persist(mem);
    } else {
      mem = JSON.parse(snap.body);
    }
    return mem;
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

function memory() {
  return mem;
}

function remember(db) {
  mem = db;
}

module.exports = { init, memory, remember, persist };
