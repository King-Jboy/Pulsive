/**
 * Wave escalation.
 *
 * The first alert goes to the highest-ranked donors only. If the request is
 * still short of pledges when the wait elapses, the next slice of the ranking
 * is notified. The channel ladder in lib/escalate.js still climbs for each
 * person already contacted; this module decides who is contacted next.
 */
const MINUTE = 60 * 1000;

function waveSize() {
  const n = Number(process.env.PULSIVE_WAVE_SIZE || 5);
  return Number.isInteger(n) && n > 0 ? n : 5;
}

function waveWaitMs(urgency) {
  if (urgency === "critical") {
    return Number(process.env.PULSIVE_WAVE_WAIT_CRITICAL_MS || 10 * MINUTE);
  }
  if (urgency === "week") {
    return Number(process.env.PULSIVE_WAVE_WAIT_WEEK_MS || 6 * 60 * MINUTE);
  }
  return Number(process.env.PULSIVE_WAVE_WAIT_SCHEDULED_MS || 24 * 60 * MINUTE);
}

function acceptedCount(request) {
  return (request.responses || []).filter((r) => r.status === "pledged" || r.status === "accepted").length;
}

function initOutreach(ranked, request, now = Date.now()) {
  const size = waveSize();
  const ids = ranked.map((r) => r.donor?.id || r.id).filter(Boolean);
  const firstIds = ids.slice(0, size);
  request.outreach = {
    rankedIds: ids,
    wave: 0,
    waveSize: size,
    notifiedIds: [...firstIds],
    lastWaveAt: new Date(now).toISOString(),
  };
  return ranked.slice(0, firstIds.length);
}

/** Donor ids for the next wave, or null when it is not time or nobody is left. */
function dueWave(request, now = Date.now()) {
  const outreach = request.outreach;
  if (!outreach || request.status !== "open") return null;
  if (acceptedCount(request) >= (request.units || 1)) return null;
  const notified = new Set(outreach.notifiedIds || []);
  const remaining = (outreach.rankedIds || []).filter((id) => !notified.has(id));
  if (!remaining.length) return null;
  const last = new Date(outreach.lastWaveAt).getTime();
  if (!Number.isFinite(last) || now - last < waveWaitMs(request.urgency)) return null;
  return remaining.slice(0, outreach.waveSize || waveSize());
}

function markWaveSent(request, ids, now = Date.now()) {
  if (!request.outreach) return request;
  request.outreach.wave += 1;
  request.outreach.notifiedIds.push(...ids);
  request.outreach.lastWaveAt = new Date(now).toISOString();
  return request;
}

module.exports = { waveSize, waveWaitMs, acceptedCount, initOutreach, dueWave, markWaveSent };
