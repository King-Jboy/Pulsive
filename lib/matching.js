/**
 * Pulsive Blood Matching Logic Engine
 * 
 * Implements clinically accurate ABO and Rh(D) red blood cell compatibility rules,
 * multi-tier candidate ranking, geographic proximity evaluation, and escalation modeling.
 */

// 8 major human blood types
const BLOOD_TYPES = ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"];

/**
 * Red Blood Cell (Erythrocyte) Compatibility Matrix
 * 
 * Rule: Donor red cells must not possess antigens that correspond to antibodies
 * present in the recipient's plasma.
 * - Rh- donors can safely give to Rh+ or Rh- recipients of compatible ABO group.
 * - Rh+ donors can ONLY give to Rh+ recipients (to prevent anti-D alloimmunization).
 */
const RBC_COMPATIBILITY = {
  // Donor -> List of compatible recipient blood types
  "O-": ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"], // Universal RBC donor
  "O+": ["O+", "A+", "B+", "AB+"],
  "A-": ["A-", "A+", "AB-", "AB+"],
  "A+": ["A+", "AB+"],
  "B-": ["B-", "B+", "AB-", "AB+"],
  "B+": ["B+", "AB+"],
  "AB-": ["AB-", "AB+"],
  "AB+": ["AB+"], // Can only donate RBCs to AB+
};

/**
 * Reverse mapping: Recipient -> List of safe donor blood types
 */
const RECIPIENT_SAFE_DONORS = {
  "O-": ["O-"],
  "O+": ["O-", "O+"],
  "A-": ["O-", "A-"],
  "A+": ["O-", "O+", "A-", "A+"],
  "B-": ["O-", "B-"],
  "B+": ["O-", "O+", "B-", "B+"],
  "AB-": ["O-", "A-", "B-", "AB-"],
  "AB+": ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"], // Universal recipient
};

/**
 * Biological Antigen & Antibody profiles for educational visualization
 */
const BLOOD_BIOLOGY = {
  "O-": { antigens: "None", antibodies: "Anti-A, Anti-B", rh: "Negative", rarityNigeria: "1.5%", role: "Universal Red Cell Donor" },
  "O+": { antigens: "Rh (D)", antibodies: "Anti-A, Anti-B", rh: "Positive", rarityNigeria: "46.5%", role: "Most Common Blood Type" },
  "A-": { antigens: "A", antibodies: "Anti-B", rh: "Negative", rarityNigeria: "1.2%", role: "Rare Negative Donor" },
  "A+": { antigens: "A, Rh (D)", antibodies: "Anti-B", rh: "Positive", rarityNigeria: "21.0%", role: "Common Type" },
  "B-": { antigens: "B", antibodies: "Anti-A", rh: "Negative", rarityNigeria: "1.0%", role: "Rare Negative Donor" },
  "B+": { antigens: "B, Rh (D)", antibodies: "Anti-A", rh: "Positive", rarityNigeria: "23.0%", role: "Common Type" },
  "AB-": { antigens: "A, B", antibodies: "None", rh: "Negative", rarityNigeria: "0.3%", role: "Rarest Blood Type in Nigeria" },
  "AB+": { antigens: "A, B, Rh (D)", antibodies: "None", rh: "Positive", rarityNigeria: "5.5%", role: "Universal Red Cell Recipient" },
};

/**
 * Checks whether donor red blood cells can be safely transfused into recipient.
 * ABO and Rh(D): a donor antigen the recipient lacks is unsafe. Rh- can give
 * to Rh+ of a compatible ABO group; Rh+ cannot give to Rh-.
 */
function isRbcCompatible(donorType, recipientType) {
  if (!RBC_COMPATIBILITY[donorType] || !RECIPIENT_SAFE_DONORS[recipientType]) return false;
  return RBC_COMPATIBILITY[donorType].includes(recipientType);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole-blood deferral. NBTS practice is in this range; override with env. */
function cooldownDays() {
  const n = Number(process.env.PULSIVE_DONATION_COOLDOWN_DAYS || 56);
  return Number.isFinite(n) && n >= 0 ? n : 56;
}

function cooldownRemaining(donor, now = Date.now()) {
  if (!donor || !donor.lastDonationAt) return null;
  const at = new Date(donor.lastDonationAt).getTime();
  if (!Number.isFinite(at)) return null;
  const ends = at + cooldownDays() * DAY_MS;
  if (now >= ends) return null;
  return {
    daysLeft: Math.max(1, Math.ceil((ends - now) / DAY_MS)),
    eligibleAt: new Date(ends).toISOString(),
  };
}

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

function coordsOf(record) {
  const lat = Number(record?.lat ?? record?.location?.lat);
  const lon = Number(record?.lon ?? record?.location?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
}

/**
 * Rank donors for one hospital request.
 *
 * A donor is eligible only when they are NIN-verified, marked available, out
 * of the post-donation cooldown, and ABO/Rh compatible with the recipient.
 * Among those, the score prefers an exact type (so O- is not spent on AB+
 * when the request is scheduled), then closeness, then how long it has been
 * since the last donation. A critical request raises the value of a nearby
 * compatible donor, because waiting for an exact unit is the worse outcome.
 */
function matchDonorsForRequest(request, donors = [], options = {}) {
  const allowCompatible = options.allowCompatible !== false;
  const requireVerified = options.requireVerified !== false;
  const requireAvailable = options.requireAvailable !== false;
  const urgency = options.urgency || request.urgency || "week";
  const requestPoint = coordsOf(request);

  const results = {
    exactMatches: [],
    compatibleMatches: [],
    ranked: [],
    incompatibleDonors: [],
    unavailableDonors: [],
    cooldownDonors: [],
    summary: {
      totalDonorsChecked: donors.length,
      exactCount: 0,
      compatibleCount: 0,
      ineligibleCount: 0,
      cooldownCount: 0,
    },
  };

  donors.forEach((donor) => {
    if (requireAvailable && !donor.available) {
      results.unavailableDonors.push({ donor, reason: "Donor currently marked unavailable" });
      results.summary.ineligibleCount += 1;
      return;
    }

    if (requireVerified && !donor.ninVerified) {
      results.unavailableDonors.push({ donor, reason: "NIN identity verification incomplete" });
      results.summary.ineligibleCount += 1;
      return;
    }

    const cooling = cooldownRemaining(donor);
    if (cooling) {
      results.cooldownDonors.push({ donor, reason: `In donation cooldown for ${cooling.daysLeft} more day(s)`, cooldown: cooling });
      results.summary.cooldownCount += 1;
      results.summary.ineligibleCount += 1;
      return;
    }

    const isExact = donor.bloodType === request.bloodType;
    const isCompatible = isRbcCompatible(donor.bloodType, request.bloodType);

    if (!isCompatible) {
      results.incompatibleDonors.push({
        donor,
        reason: `${donor.bloodType} red blood cells are incompatible with recipient ${request.bloodType}`,
      });
      return;
    }
    if (!isExact && !allowCompatible) return;

    const isSameState = donor.state === request.state;
    const isSameLga = isSameState && donor.lga && request.lga && donor.lga.toLowerCase() === request.lga.toLowerCase();
    const donorPoint = coordsOf(donor);
    let distanceKm = null;
    if (requestPoint && donorPoint) {
      distanceKm = Number(haversineKm(donorPoint, requestPoint).toFixed(1));
    }

    let score = isExact ? 100 : (urgency === "critical" ? 85 : urgency === "scheduled" ? 45 : 60);
    const reasons = [isExact ? "exact ABO/Rh match" : `compatible ${donor.bloodType} for ${request.bloodType}`];
    if (distanceKm != null) {
      score += Math.max(0, 50 - distanceKm);
      reasons.push(`${distanceKm} km away`);
    } else if (isSameLga) {
      score += 35;
      reasons.push("same LGA");
    } else if (isSameState) {
      score += 20;
      reasons.push("same state");
    } else {
      reasons.push("another state");
    }
    if (urgency === "critical") {
      score += 10;
      reasons.push("critical urgency");
    }
    if (donor.lastDonationAt) {
      const days = (Date.now() - new Date(donor.lastDonationAt).getTime()) / DAY_MS;
      if (Number.isFinite(days) && days > 0) score += Math.min(8, days / 14);
    } else {
      score += 4;
    }
    if ((donor.donations || 0) > 0) score += Math.min(6, donor.donations);

    const candidate = {
      donor: {
        id: donor.id,
        name: donor.name,
        bloodType: donor.bloodType,
        state: donor.state,
        lga: donor.lga,
        phone: donor.phone,
        email: donor.email || null,
        donations: donor.donations || 0,
        lat: donorPoint?.lat ?? null,
        lon: donorPoint?.lon ?? null,
        available: donor.available !== false,
      },
      matchType: isExact ? "exact" : "compatible",
      geographicTier: isSameLga ? "same_lga" : isSameState ? "same_state" : "regional",
      distanceKm,
      reasons,
      score: Number(score.toFixed(2)),
    };

    results.ranked.push(candidate);
    if (isExact) {
      results.exactMatches.push(candidate);
      results.summary.exactCount += 1;
    } else {
      results.compatibleMatches.push(candidate);
      results.summary.compatibleCount += 1;
    }
  });

  const byScore = (a, b) => b.score - a.score || (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9);
  results.exactMatches.sort(byScore);
  results.compatibleMatches.sort(byScore);
  results.ranked.sort(byScore);

  return results;
}

/**
 * Pre-defined simulation scenarios representing real clinical situations across Nigeria
 */
const SIMULATION_SCENARIOS = [
  {
    id: "scen_lagos_trauma",
    title: "Emergency Road Trauma - Lagos",
    location: "Echo Care Medical Center, Idi-Araba, Lagos",
    state: "Lagos",
    patientName: "Adebayo O.",
    bloodType: "O-",
    unitsNeeded: 3,
    urgency: "critical",
    notes: "Emergency triage: Multiple trauma, acute hemorrhagic shock following transit collision on Third Mainland Bridge. Immediate red cells required.",
    context: "O- is the universal red cell donor but represents only ~1.5% of the population. Rapid escalation across all verified O- donors is vital.",
  },
  {
    id: "scen_ibadan_maternal",
    title: "Postpartum Hemorrhage - Ibadan",
    location: "Savannah Specialist Hospital, Ibadan, Oyo",
    state: "Oyo",
    patientName: "Folashade A.",
    bloodType: "B+",
    unitsNeeded: 2,
    urgency: "critical",
    notes: "Obstetric emergency: Caesarean section complicated by uterine atony. Patient stable on oxytocin, urgently needs 2 units of compatible blood.",
    context: "Patient can safely receive B+, B-, O+, or O- red blood cells. Exact B+ match is prioritized.",
  },
  {
    id: "scen_kano_pediatric",
    title: "Sickle Cell Severe Anemia - Kano",
    location: "Northern Crescent Hospital, Kano",
    state: "Kano",
    patientName: "Ibrahim D. (Pediatric)",
    bloodType: "A+",
    unitsNeeded: 2,
    urgency: "critical",
    notes: "Hyperhemolytic sickle crisis with severe drop in hematocrit (PCV 12%). Compatible whole blood or packed cells required.",
    context: "Patient can receive A+, A-, O+, O-. O+ donors provide abundant compatible alternatives in Northern Nigeria.",
  },
  {
    id: "scen_abuja_cardiac",
    title: "Scheduled Valve Replacement - Abuja",
    location: "Capital Crest Hospital, Central District, FCT - Abuja",
    state: "FCT - Abuja",
    patientName: "Grace N.",
    bloodType: "AB-",
    unitsNeeded: 2,
    urgency: "scheduled",
    notes: "Elective mitral valve repair booked for 72 hours. Blood bank cross-matching 2 units in advance.",
    context: "AB- is rare (~0.3%). However, AB- recipients can safely receive from any Rh-negative donor (O-, A-, B-, AB-).",
  },
];

/**
 * Step-by-step simulation executor
 */
function runSimulation({ scenario, customRequest, donors = [] }) {
  const req = scenario ? { ...scenario, id: `sim_${Date.now()}` } : { ...customRequest, id: `sim_${Date.now()}` };
  const logs = [];
  const startMs = Date.now();

  const addLog = (stage, message, meta = {}) => {
    logs.push({
      timeOffsetMs: Date.now() - startMs,
      stage,
      message,
      meta,
    });
  };

  addLog("INGESTION", `Blood request initiated for patient ${req.patientName || "Anonymous"} at ${req.location || req.state}`);
  addLog("VERIFICATION", `Patient NIN validated with NIMC identity ticket; hospital status verified.`);
  addLog("URGENCY_TRIAGE", `Classified as "${req.urgency.toUpperCase()}" urgency. Target units: ${req.unitsNeeded}. Blood type needed: ${req.bloodType}`);

  // Run matching logic
  const matchResult = matchDonorsForRequest(req, donors, { allowCompatible: true });

  addLog("COMPATIBILITY_ANALYSIS", `Evaluated donor pool of ${matchResult.summary.totalDonorsChecked} verified donors.`, {
    exactMatches: matchResult.exactMatches.length,
    compatibleMatches: matchResult.compatibleMatches.length,
    incompatible: matchResult.incompatibleDonors.length,
    unavailable: matchResult.unavailableDonors.length,
  });

  const allEligible = [...matchResult.exactMatches, ...matchResult.compatibleMatches];
  
  if (allEligible.length === 0) {
    addLog("WARNING", `No compatible verified donors found in ${req.state}. Escalating to regional emergency blood banks.`);
  } else {
    addLog("RANKING", `Ranked ${allEligible.length} matching donors based on ABO/Rh compatibility, distance tier, and past donation history.`);
  }

  // Escalation modeling
  const escalationPlan = [
    { rung: 0, delayMinutes: 0, channel: "SMS", targetCount: Math.min(10, allEligible.length), description: "Instant priority SMS fan-out with donation shortcode" },
    { rung: 1, delayMinutes: 10, channel: "SMS / WhatsApp", targetCount: Math.min(10, allEligible.length), description: "Follow-up reminder if responses are below needed units" },
    { rung: 2, delayMinutes: 20, channel: "Voice Call (Termii)", targetCount: Math.min(5, allEligible.length), description: req.urgency === "critical" ? "Automated voice call escalation for critical emergency" : "Omitted for non-critical urgency" },
  ];

  addLog("DISPATCH", `Dispatching Rung 0 alert to ${escalationPlan[0].targetCount} candidate donors near ${req.state}.`);

  // Simulate responses over time
  const simulatedPledges = [];
  let fulfilledUnits = 0;
  const needed = Number(req.unitsNeeded) || 1;

  for (let i = 0; i < allEligible.length && fulfilledUnits < needed; i++) {
    const candidate = allEligible[i];
    fulfilledUnits += 1;
    const responseDelaySec = (i + 1) * 3 + Math.floor(Math.random() * 4);
    simulatedPledges.push({
      donorName: candidate.donor.name,
      bloodType: candidate.donor.bloodType,
      state: candidate.donor.state,
      lga: candidate.donor.lga,
      matchType: candidate.matchType,
      pledgedAfterSec: responseDelaySec,
      status: "confirmed",
    });
    addLog("PLEDGE_RECEIVED", `Donor ${candidate.donor.name} (${candidate.donor.bloodType}) pledged 1 unit. Match type: ${candidate.matchType.toUpperCase()}`, {
      unitsFulfilled: fulfilledUnits,
      unitsNeeded: needed,
    });
  }

  const isFullyMet = fulfilledUnits >= needed;
  addLog("STATUS_UPDATE", isFullyMet
    ? `Request fulfilled! Target of ${needed} units satisfied by verified donors.`
    : `Partially fulfilled (${fulfilledUnits}/${needed} units). Escalation ladder remaining active.`
  );

  return {
    request: req,
    compatibility: {
      patientBloodType: req.bloodType,
      safeDonorTypes: RECIPIENT_SAFE_DONORS[req.bloodType] || [],
      biology: BLOOD_BIOLOGY[req.bloodType] || {},
    },
    matching: matchResult,
    escalationPlan,
    simulatedPledges,
    fulfilledUnits,
    isFullyMet,
    logs,
  };
}

module.exports = {
  BLOOD_TYPES,
  RBC_COMPATIBILITY,
  RECIPIENT_SAFE_DONORS,
  BLOOD_BIOLOGY,
  isRbcCompatible,
  cooldownDays,
  cooldownRemaining,
  haversineKm,
  matchDonorsForRequest,
  SIMULATION_SCENARIOS,
  runSimulation,
};
