/**
 * Alert escalation.
 *
 * An emergency alert that silently fails is worse than one that was never
 * sent, because everyone believes it arrived. So a critical request does not
 * rely on one channel: it walks a ladder, and each rung is only climbed if the
 * one before it has not produced a response in time.
 *
 * The ladder is capped and never climbs for a donor who has already pledged.
 * Both matter: an unbounded ladder costs money and, in the worst case, becomes
 * spam.
 */
const LADDER = [
  { channel: "sms", afterMinutes: 0, kinds: ["donorAlert"] },
  { channel: "voice", afterMinutes: 15, kinds: ["donorAlert"] },
  { channel: "sms", afterMinutes: 45, kinds: ["donorAlert"] },
];

/** Only urgent work is escalated. A this-week request never pages anyone. */
const ESCALATED_URGENCIES = ["critical"];

const MINUTE = 60 * 1000;

const isEscalated = (request) => ESCALATED_URGENCIES.includes(request.urgency);

/**
 * Create one alert per matched donor, each starting at rung 0.
 * The alert is the unit that gets escalated, responded to, and stopped.
 */
function openAlerts({ db, request, donors }) {
  db.alerts = db.alerts || [];
  const opened = [];
  for (const donor of donors) {
    const alert = {
      id: `alr_${Buffer.from(`${request.id}:${donor.id}`).toString("base64url").slice(0, 24)}`,
      requestId: request.id,
      donorId: donor.id,
      to: donor.phone,
      bloodType: request.bloodType,
      urgency: request.urgency,
      hospital: request.hospitalName,
      state: request.state,
      // consent: this donor must have agreed to be contacted at all
      contactedAt: new Date().toISOString(),
      respondedAt: null,
      closedAt: null,
      steps: [],
    };
    const existing = db.alerts.findIndex((a) => a.id === alert.id);
    if (existing >= 0) db.alerts[existing] = alert;
    else db.alerts.push(alert);
    opened.push(alert);
  }
  db.alerts = db.alerts.slice(-5000);
  return opened;
}

/** The next rung for an alert, or null when it is done climbing. */
function nextStep(alert, now = Date.now()) {
  if (alert.respondedAt || alert.closedAt) return null;
  if (!ESCALATED_URGENCIES.includes(alert.urgency)) return null;
  const done = alert.steps.length;
  if (done >= LADDER.length) return null;

  const step = LADDER[done];
  const openedAt = new Date(alert.contactedAt).getTime();
  const dueAt = openedAt + step.afterMinutes * MINUTE;
  if (now < dueAt) return null;
  return { ...step, index: done, dueInMinutes: Math.round((dueAt - now) / MINUTE) };
}

/** Alerts whose next rung is due now. */
function dueAlerts(db, now = Date.now()) {
  return (db.alerts || [])
    .map((a) => ({ alert: a, step: nextStep(a, now) }))
    .filter((x) => x.step);
}

/** A donor pledging closes their alert: we never chase someone who responded. */
function markResponded(db, requestId, donorId, at = new Date().toISOString()) {
  const alert = (db.alerts || []).find(
    (a) => a.requestId === requestId && a.donorId === donorId && !a.respondedAt
  );
  if (!alert) return null;
  alert.respondedAt = at;
  alert.closedAt = at;
  return alert;
}

function recordStep(alert, { channel, provider, error, at = new Date().toISOString() }) {
  alert.steps.push({ channel, provider, ok: !error, error: error || null, at });
  return alert;
}

const stats = (db) => {
  const alerts = db.alerts || [];
  return {
    total: alerts.length,
    open: alerts.filter((a) => !a.respondedAt && !a.closedAt).length,
    responded: alerts.filter((a) => a.respondedAt).length,
    escalated: alerts.filter((a) => a.steps.length > 1).length,
  };
};

module.exports = { LADDER, ESCALATED_URGENCIES, isEscalated, openAlerts, nextStep, dueAlerts, markResponded, recordStep, stats };
