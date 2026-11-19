/**
 * JWT (HS256) for donors, hospitals, and admins.
 *
 * Signed with PULSIVE_AUTH_SECRET, falling back to the ticket secret so a
 * single local secret is enough. This is a real three-part JWT, not a random
 * session id: header, payload, HMAC.
 */
const crypto = require("node:crypto");

function secret() {
  return process.env.PULSIVE_AUTH_SECRET
    || process.env.PULSIVE_TICKET_SECRET
    || "pulsive-dev-auth-secret-change-me";
}

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

function signJwt(claims, ttlMs = 24 * 60 * 60 * 1000) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({
    ...claims,
    iat: now,
    exp: now + Math.floor(ttlMs / 1000),
  }));
  const sig = crypto.createHmac("sha256", secret()).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

function verifyJwt(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = crypto.createHmac("sha256", secret()).update(`${header}.${payload}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let body;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!body || typeof body.exp !== "number" || body.exp < Math.floor(Date.now() / 1000)) return null;
  if (body.alg && body.alg !== "HS256") return null;
  return body;
}

function tokenFromRequest(req, url) {
  const header = String(req.headers.authorization || "");
  const bearer = /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : "";
  return bearer
    || req.headers["x-access-token"]
    || req.headers["x-donor-token"]
    || req.headers["x-hospital-token"]
    || (url && url.searchParams.get("token"))
    || "";
}

module.exports = { secret, signJwt, verifyJwt, tokenFromRequest };
