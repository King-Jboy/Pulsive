/**
 * Pulsive notifications.
 *
 * The value of the product is that a donor hears about a matching request, so
 * delivery is a first-class concern rather than a side effect. Every message is
 * recorded before it is sent and updated afterwards, so a failed send is
 * visible and retryable instead of vanishing.
 *
 * Transports are chosen by env var. `log` is the default and writes to the
 * server log plus the database, so the whole flow is testable with no account.
 */
const crypto = require("node:crypto");

const CONFIG = {
  transport: (process.env.PULSIVE_NOTIFY_TRANSPORT || "log").toLowerCase(),
  termiiApiKey: process.env.TERMII_API_KEY || "",
  termiiSenderId: process.env.TERMII_SENDER_ID || "Pulsive",
  // Nigeria has no DLT portal: that is India's TRAI system. The real gate is a
  // per-telco alphanumeric Sender ID, and the DND (transactional) route takes
  // 4-6 weeks to approve. It is the only route that reaches numbers on the
  // national do-not-disturb registry, and the only one exempt from MTN's
  // 8pm-8am blackout, so emergency alerts must use it.
  termiiChannel: process.env.TERMII_CHANNEL || "dnd",
  dlrUrl: process.env.PULSIVE_DLR_URL || "",
  atApiKey: process.env.AFRICAS_TALKING_API_KEY || "",
  atSenderId: process.env.AFRICAS_TALKING_SENDER_ID || "Pulsive",
  webhookUrl: process.env.PULSIVE_NOTIFY_WEBHOOK_URL || "",
};

/** Every template takes one object, so the call sites stay uniform. */
const MESSAGES = {
  donorAlert: ({ request, hospital, shortcode }) =>
    `URGENT: ${hospital.name} in ${request.state} needs ${request.bloodType} blood ` +
    `(${request.unitsNeeded} unit${request.unitsNeeded === 1 ? "" : "s"}). ` +
    `Open Pulsive to respond. Ref ${request.id}.`,

  hospitalNewRequest: ({ request }) =>
    `Your ${request.bloodType} request for ${request.unitsNeeded} unit(s) at ` +
    `${request.hospitalName} is live. Matching donors in ${request.state} are being alerted.`,

  hospitalPledge: ({ donor, request }) =>
    `${donor.name} (${donor.bloodType}) pledged blood for your ${request.bloodType} request at ` +
    `${request.hospitalName}. Call ${donor.phone} to confirm.`,

  donorRegistered: () =>
    `Welcome to Pulsive. You are registered as a donor and we will alert you when your blood type is needed.`,

  hospitalRegistered: ({ hospital }) =>
    `Pulsive: ${hospital.name} is registered. Post a blood request once your licence is verified.`,

  otp: ({ code }) => `Your Pulsive code is ${code}. It expires in 10 minutes. Never share it.`,
};

function renderSms(kind, data) {
  const fn = MESSAGES[kind];
  if (!fn) throw new Error(`Unknown notification kind: ${kind}`);
  return fn(data);
}

const IS_LIVE_CONFIRMED = process.env.PULSIVE_LIVE_CONFIRMED === "true";

const transports = {
  async log() {
    // No account needed: the caller records the row, this just confirms.
    return { provider: "log", providerId: `log-${Date.now()}` };
  },

  async termii({ to, message }) {
    if (!IS_LIVE_CONFIRMED) {
      console.warn(`[PULSIVE MOCK SAFETY] Outbound live SMS to ${to} intercepted. Set PULSIVE_LIVE_CONFIRMED=true to enable live carrier dispatch.`);
      return {
        provider: "termii-mock-sandbox",
        providerId: `termii-mock-${Date.now()}`,
        status: 200,
        error: null,
      };
    }
    // Termii wants 2348012345678, not +2348012345678.
    const international = String(to).replace(/\D/g, "").replace(/^234/, "234");
    const payload = {
      api_key: CONFIG.termiiApiKey,
      to: international,
      from: CONFIG.termiiSenderId,
      sms: message,
      type: "plain",
      channel: CONFIG.termiiChannel,
    };
    // Networks filter rather than reject, so "sent" is not "delivered". Ask for
    // a receipt and record it.
    if (CONFIG.dlrUrl) payload.dlr_url = CONFIG.dlrUrl;

    const res = await fetch("https://api.termii.com/api/sms/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    const entry = (body.response?.SMSMessageDetails || [])[0] || {};
    return {
      provider: "termii",
      providerId: entry.messageId || `termii-${Date.now()}`,
      status: res.status,
      error: res.ok ? null : body.message || `Termii responded ${res.status}`,
    };
  },

  async africastalking({ to, message }) {
    if (!IS_LIVE_CONFIRMED) {
      console.warn(`[PULSIVE MOCK SAFETY] Outbound live SMS to ${to} intercepted. Set PULSIVE_LIVE_CONFIRMED=true to enable live carrier dispatch.`);
      return {
        provider: "africastalking-mock-sandbox",
        providerId: `at-mock-${Date.now()}`,
        status: 200,
        cost: "0.00",
        error: null,
      };
    }
    const res = await fetch("https://api.africastalking.com/version1/messaging", {
      method: "POST",
      headers: { "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        username: "sandbox",
        apiKey: CONFIG.atApiKey,
        to,
        message,
        from: CONFIG.atSenderId,
      }),
    });
    const body = await res.json().catch(() => ({}));
    const entry = (body.SMSMessageRecipients || [])[0] || {};
    return {
      provider: "africastalking",
      providerId: `at-${Date.now()}`,
      status: res.status,
      // Africa's Talking reports per-recipient cost and status.
      cost: entry.cost || null,
      error: res.ok && entry.statusCode === "Success" ? null : body.UserMessage || `Africa's Talking responded ${res.status}`,
    };
  },

  /** Automated text-to-speech call. The last rung before a human picks it up. */
  async voice({ to, message }) {
    if (!CONFIG.termiiApiKey) {
      if (CONFIG.transport === "webhook" && CONFIG.webhookUrl) {
        return transports.webhook({ to, message, kind: "voice" });
      }
      return {
        provider: "voice",
        providerId: null,
        status: 503,
        error: "Voice transport not configured: Termii API key is required for voice calls.",
      };
    }
    if (!IS_LIVE_CONFIRMED) {
      console.warn(`[PULSIVE MOCK SAFETY] Outbound live voice call to ${to} intercepted. Set PULSIVE_LIVE_CONFIRMED=true to enable live carrier dispatch.`);
      return {
        provider: "termii-voice-mock-sandbox",
        providerId: `voice-mock-${Date.now()}`,
        status: 200,
        error: null,
      };
    }
    try {
      const res = await fetch("https://api.termii.com/api/sms/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: CONFIG.termiiApiKey,
        to: String(to).replace(/\D/g, "").replace(/^234/, "234"),
        from: CONFIG.termiiSenderId,
        // Spoken text, so no abbreviations or symbols the voice cannot read.
        sms: message.replace(/O\+/g, "O positive").replace(/[^\w ,.:;'-]/g, " "),
        type: "plain",
        channel: "voice",
      }),
    });
    const body = await res.json().catch(() => ({}));
    return {
      provider: "termii-voice",
      providerId: (body.response?.SMSMessageDetails || [])[0]?.messageId || `voice-${Date.now()}`,
      status: res.status,
      error: res.ok ? null : body.message || `Voice call responded ${res.status}`,
    };
  } catch (err) {
    return {
      provider: "termii-voice",
      providerId: null,
      status: 502,
      error: `Voice call failed: ${err.message}`,
    };
  }
  },

  async email({ to, message, kind }) {
    const url = process.env.PULSIVE_EMAIL_WEBHOOK_URL;
    if (!url) {
      return { provider: "email-stub", providerId: `email-${Date.now()}`, status: 200, stubbed: true, error: null };
    }
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, message, kind, channel: "email" }),
    });
    return {
      provider: "email-webhook",
      providerId: `email-${Date.now()}`,
      status: res.status,
      stubbed: false,
      error: res.ok ? null : `Email webhook responded ${res.status}`,
    };
  },

  async webhook({ to, message, kind }) {
    const res = await fetch(CONFIG.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, message, kind }),
    });
    return { provider: "webhook", providerId: `hook-${Date.now()}`, status: res.status, error: res.ok ? null : `Webhook responded ${res.status}` };
  },
};

const transport = () => transports[CONFIG.transport] || transports.log;

const configured = () => {
  switch (CONFIG.transport) {
    case "termii": return !!CONFIG.termiiApiKey;
    case "africastalking": return !!CONFIG.atApiKey;
    case "webhook": return !!CONFIG.webhookUrl;
    default: return true;
  }
};

/**
 * Send one message. The row is written by the caller before the call and
 * completed here, so a crash mid-send leaves a visible "sending" row rather
 * than a silent gap.
 */
async function send({ db, to, kind, data, donorId = null, hospitalId = null, requestId = null, channel = null }) {
  let message;
  try {
    message = renderSms(kind, data);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const row = {
    id: `ntf_${crypto.randomBytes(6).toString("hex")}`,
    kind,
    to,
    message,
    donorId,
    hospitalId,
    requestId,
    transport: channel || CONFIG.transport,
    channel: channel || "sms",
    state: "sending",
    createdAt: new Date().toISOString(),
  };
  db.notifications = db.notifications || [];
  db.notifications.unshift(row);
  db.notifications = db.notifications.slice(0, 1000);

  if (!to) {
    row.state = "failed";
    row.error = "No phone number on file for this recipient.";
    return { ok: false, error: row.error, id: row.id };
  }

  const complete = (result) => {
    row.state = result.error ? "failed" : "sent";
    row.error = result.error || null;
    row.provider = result.provider;
    row.providerId = result.providerId;
    row.cost = result.cost ?? null;
    return { ok: !result.error, error: row.error, id: row.id, cost: row.cost, stubbed: !!result.stubbed };
  };

  try {
    // Email is a separate plug. With no webhook it is recorded and not sent,
    // which is the stub used in development and in tests.
    if (channel === "email") {
      if (!process.env.PULSIVE_EMAIL_WEBHOOK_URL) {
        return complete({ provider: "email-stub", providerId: `email-${Date.now()}`, stubbed: true });
      }
      return complete(await transports.email({ to, message, kind }));
    }
    // In log mode nothing leaves the machine, whatever the channel. Otherwise a
    // demo run would fire a real voice call at the provider with an empty key.
    if (CONFIG.transport === "log") {
      return complete({ provider: "log", providerId: `log-${Date.now()}`, stubbed: true });
    }
    // An explicit channel overrides the transport for this one message, so the
    // ladder can reach the voice rung without a second account.
    const chosen = channel === "voice" ? transports.voice : transport();
    return complete(await chosen({ to, message, kind, data }));
  } catch (err) {
    row.state = "failed";
    row.error = err.message;
    return { ok: false, error: err.message, id: row.id };
  }
}

/** Fan a message out to every matching donor. Returns counts, never throws. */
async function fanOutDonors({ db, kind, data, donors, limit = 500 }) {
  const results = [];
  for (const donor of donors.slice(0, limit)) {
    results.push(
      await send({
        db,
        to: donor.phone,
        kind,
        data: { ...data, donor },
        donorId: donor.id,
        requestId: data.request?.id || null,
      })
    );
    if (donor.email) {
      results.push(
        await send({
          db,
          to: donor.email,
          kind,
          data: { ...data, donor },
          donorId: donor.id,
          requestId: data.request?.id || null,
          channel: "email",
        })
      );
    }
  }
  return {
    attempted: results.length,
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
  };
}

function config() {
  return { transport: CONFIG.transport, configured: configured() };
}

module.exports = { CONFIG, MESSAGES, renderSms, send, fanOutDonors, config, transports };
