/**
 * NIN / vNIN check interface.
 *
 * The HTTP layer calls `check` and never a vendor SDK directly. Implementations
 * are the adapters in lib/verify.js (mock, dojah, mono, verifyme, checkmyninbvn).
 * `mock` is the stub: it answers from sample records and does not contact NIMC.
 * Select a live adapter with PULSIVE_IDENTITY_PROVIDER plus that vendor's key.
 *
 * The raw NIN is an argument to the check only. Persistence stores the keyed
 * HMAC from lib/nin.js, never this value.
 */
const verify = require("./verify");

async function check(input) {
  return verify.verifyIdentity(input);
}

function providerName() {
  return verify.CONFIG.identityProvider;
}

module.exports = { check, providerName };
