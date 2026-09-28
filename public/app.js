/* Pulsive frontend helpers - no framework, no build step. */
const Pulsive = (() => {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ------------------------------------------------------------ motion --- */
  const motion = (() => {
    let observer = null;
    let observerFired = false;
    let failsafeArmed = false;
    const REVEAL_SELECTOR = ".step, .path, .stats .grid > div, .section h2, .toolbar .field, .req";

    const stagger = (nodes) => {
      const groups = new Map();
      nodes.forEach((n) => {
        const parent = n.parentElement;
        if (!groups.has(parent)) groups.set(parent, []);
        groups.get(parent).push(n);
      });
      groups.forEach((children) => {
        children.forEach((n, i) => n.style.setProperty("--reveal-delay", `${Math.min(i, 6) * 0.09}s`));
      });
    };

    const ensureObserver = () => {
      if (observer || reduceMotion) return observer;
      observer = new IntersectionObserver(
        (entries) => {
          observerFired = true;
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            entry.target.classList.add("is-in");
            observer.unobserve(entry.target);
          });
        },
        { threshold: 0.18, rootMargin: "0px 0px -8% 0px" }
      );
      return observer;
    };

    const revealAll = (root) => {
      root.querySelectorAll(".will-reveal").forEach((n) => n.classList.add("is-in"));
    };

    const observe = (root = document) => {
      if (reduceMotion) return;
      if (!("IntersectionObserver" in window)) {
        // No observer support: show everything rather than hide it forever.
        root.querySelectorAll(REVEAL_SELECTOR).forEach((n) => n.classList.add("is-in"));
        return;
      }
      const nodes = [...root.querySelectorAll(REVEAL_SELECTOR)].filter((n) => !n.classList.contains("is-in"));
      if (!nodes.length) return;
      stagger(nodes);
      const io = ensureObserver();
      // Only now, with the observer confirmed live, do these elements get the
      // hidden start state. Adding `will-reveal` any earlier risks content that
      // stays invisible if the observer never fires for it.
      nodes.forEach((n) => n.classList.add("will-reveal"));
      nodes.forEach((n) => io.observe(n));
      // Failsafe: if the observer has not delivered a single callback shortly
      // after load, it is not going to. Reveal everything rather than leave
      // sections of the page permanently blank. Reveal-on-scroll is a nicety;
      // readable content is a requirement.
      if (!failsafeArmed) {
        failsafeArmed = true;
        setTimeout(() => {
          if (!observerFired) revealAll(document);
        }, 1200);
      }
    };

    const countUp = (el) => {
      const target = Number(el.dataset.count);
      if (!Number.isFinite(target)) return;
      const suffix = el.dataset.suffix || "";
      if (reduceMotion) {
        el.textContent = target.toLocaleString("en-NG") + suffix;
        return;
      }
      const duration = 1200;
      const start = performance.now();
      const tick = (now) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        el.textContent = Math.round(target * eased).toLocaleString("en-NG") + suffix;
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };

    let counterObserver = null;
    const observeCounters = () => {
      if (reduceMotion) return;
      const counters = [...document.querySelectorAll("[data-count]")].filter(
        (c) => !c.dataset.counted
      );
      if (!counters.length) return;
      if (!counterObserver) {
        counterObserver = new IntersectionObserver(
          (entries) => {
            entries.forEach((entry) => {
              if (!entry.isIntersecting) return;
              entry.target.dataset.counted = "1";
              countUp(entry.target);
              counterObserver.unobserve(entry.target);
            });
          },
          { threshold: 0.5 }
        );
      }
      counters.forEach((c) => counterObserver.observe(c));
    };

    const init = () => {
      document.documentElement.classList.add("js");
      observe();
      observeCounters();
    };

    return { init, observe, observeCounters };
  })();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", motion.init);
  } else {
    motion.init();
  }

  /* Theme. The head script has already set data-theme; this only handles the
     toggle, and follows the OS while the visitor has not chosen for themselves. */
  const themeButton = document.querySelector("[data-theme-toggle]");
  if (themeButton) {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = (dark) => {
      document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
      themeButton.setAttribute("aria-label", `Switch to ${dark ? "light" : "dark"} theme`);
    };
    const current = () => document.documentElement.getAttribute("data-theme") === "dark";
    apply(current());
    themeButton.addEventListener("click", () => {
      const dark = !current();
      apply(dark);
      try { localStorage.setItem("pulsive.theme", dark ? "dark" : "light"); } catch { /* private mode */ }
    });
    // Only track the OS while nothing is stored, so it never fights the toggle.
    media.addEventListener("change", (e) => {
      let saved = null;
      try { saved = localStorage.getItem("pulsive.theme"); } catch { /* ignore */ }
      if (!saved) apply(e.matches);
    });
  }

  /* The nav links collapse behind a toggle on narrow screens. */
  const navToggle = document.querySelector("[data-nav-toggle]");
  if (navToggle) {
    const nav = document.getElementById(navToggle.getAttribute("aria-controls"));
    const setOpen = (open) => {
      nav.classList.toggle("is-open", open);
      navToggle.setAttribute("aria-expanded", String(open));
    };
    navToggle.addEventListener("click", () => setOpen(!nav.classList.contains("is-open")));
    nav.addEventListener("click", (e) => {
      if (e.target.closest("a")) setOpen(false);
    });
  }

  const api = async (path, options = {}) => {
    const res = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error || "Something went wrong.");
      err.field = body.field;
      err.status = res.status;
      throw err;
    }
    return body;
  };

  const escapeHtml = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  /** Day / month / year selects instead of the native date picker, which
   *  renders inconsistently and gives no room for a clear label. */
  const buildDob = (root = document) => {
    const day = root.querySelector("#dobDay");
    const month = root.querySelector("#dobMonth");
    const year = root.querySelector("#dobYear");
    if (!day || !month || !year || day.options.length) return;

    day.add(new Option("DD", ""));
    for (let d = 1; d <= 31; d++) day.add(new Option(String(d).padStart(2, "0"), String(d)));
    month.add(new Option("MM", ""));
    MONTHS.forEach((m, i) => month.add(new Option(m, String(i + 1).padStart(2, "0"))));
    const thisYear = new Date().getFullYear();
    year.add(new Option("YYYY", ""));
    for (let y = thisYear; y >= thisYear - 70; y--) year.add(new Option(String(y), String(y)));

    // Adjust the day list as the month changes, properly restoring days when moving back to longer months.
    const trimDays = () => {
      const m = Number(month.value);
      const max = !m ? 31 : [4, 6, 9, 11].includes(m) ? 30 : m === 2 ? 29 : 31;
      const currentVal = day.value;
      day.options.length = 0;
      day.add(new Option("DD", ""));
      for (let d = 1; d <= max; d++) {
        day.add(new Option(String(d).padStart(2, "0"), String(d)));
      }
      if (currentVal && Number(currentVal) <= max) {
        day.value = currentVal;
      } else {
        day.value = "";
      }
    };
    month.addEventListener("change", trimDays);
  };

  const dobValue = (root = document) => {
    const day = root.querySelector("#dobDay")?.value;
    const month = root.querySelector("#dobMonth")?.value;
    const year = root.querySelector("#dobYear")?.value;
    return day && month && year ? `${year}-${month}-${day.padStart ? day.padStart(2, "0") : day}` : "";
  };

  /** LGA list follows the state selection. */
  const bindLga = ({ state, lga, hint } = {}) => {
    const stateSel = typeof state === "string" ? document.getElementById(state) : state;
    const lgaSel = typeof lga === "string" ? document.getElementById(lga) : lga;
    if (!stateSel || !lgaSel) return;
    const hintEl = hint ? (typeof hint === "string" ? document.getElementById(hint) : hint) : null;

    const reset = () => {
      lgaSel.innerHTML = "";
      lgaSel.add(new Option("Select a state first", ""));
      lgaSel.disabled = true;
      if (hintEl) hintEl.textContent = "";
    };

    const fill = async () => {
      const chosen = stateSel.value;
      reset();
      if (!chosen) return;
      lgaSel.add(new Option("Loading...", ""));
      try {
        const { lgas } = await api(`/api/lgas?state=${encodeURIComponent(chosen)}`);
        lgaSel.innerHTML = "";
        lgaSel.add(new Option(`Select an LGA in ${chosen}`, ""));
        lgas.forEach((l) => lgaSel.add(new Option(l, l)));
        lgaSel.disabled = lgas.length === 0;
        if (hintEl) {
          hintEl.textContent = lgas.length
            ? `${chosen} has ${lgas.length} local government areas.`
            : `No LGA list available for ${chosen}.`;
        }
      } catch (err) {
        lgaSel.innerHTML = "";
        lgaSel.add(new Option("Could not load LGAs", ""));
        lgaSel.disabled = true;
        if (hintEl) hintEl.textContent = err.message;
      }
    };

    stateSel.addEventListener("change", fill);
    if (stateSel.value) fill();
    else reset();
  };

  /* ------------------------------------------------------ verification --- */

  const ticketStore = {
    get: (kind) => {
      try { return sessionStorage.getItem(`pulsive.ticket.${kind}`); } catch { return null; }
    },
    set: (kind, value) => { try { sessionStorage.setItem(`pulsive.ticket.${kind}`, value); } catch {} },
    clear: (kind) => { try { sessionStorage.removeItem(`pulsive.ticket.${kind}`); } catch {} },
  };

  const CHECK_ICON = { true: "✓", false: "✕", null: "–" };

  /** Render the per-field result of an identity or CAC check. */
  const renderChecks = (checks) =>
    checks
      .map(
        (c) => `<li class="check ${c.match === true ? "ok" : c.match === false ? "bad" : "skip"}">
          <span class="mark-sm" aria-hidden="true">${CHECK_ICON[String(c.match)]}</span>
          <span class="check-label">${Pulsive.escapeHtml(c.label)}</span>
          <span class="check-detail">${Pulsive.escapeHtml(c.detail)}</span>
        </li>`
      )
      .join("");

  /** Ask the browser where the user is, with an explicit consent prompt. */
  const currentPosition = () =>
    new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error("This browser cannot share a location."));
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy }),
        (err) => reject(new Error(
          err.code === 1
            ? "Location permission denied. You can still register without it."
            : "Could not get your location. Check that location services are on."
        )),
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
      );
    });

  let verifyConfig = null;
  /** Surface demo mode so a sample lookup is never mistaken for a real check. */
  const loadVerifyConfig = async () => {
    try {
      verifyConfig = await api("/api/verify/config");
      if (verifyConfig.demo) {
        const el = document.querySelector("[data-demo-banner]");
        if (el) {
          el.hidden = false;
          el.className = "demo-banner";
          // Hospitals are checked against CAC, not NIMC, so the wording follows
          // what the page actually asks for.
          el.innerHTML = el.dataset.demoEntity === "cac"
            ? `<strong>Demo mode.</strong> No verification provider key is set, so hospital
              licence checks run against sample records, not the real CAC register.
              Any registration number you enter here will be reported as not found.`
            : `<strong>Demo mode.</strong> No verification provider key is set, so
              identity checks run against sample records, not the real NIMC register.
              Any NIN you enter here will be reported as not found.`;
        }
      }
      return verifyConfig;
    } catch {
      return null;
    }
  };

  const verifyIdentity = (payload) =>
    api("/api/verify/nin", { method: "POST", body: JSON.stringify({ consent: true, ...payload }) });

  const verifyHospitalRecord = (payload) =>
    api("/api/verify/hospital", { method: "POST", body: JSON.stringify(payload) });

  const verifyLocation = (payload) => {
    if (payload.position) delete payload.position;
    return api("/api/verify/location", { method: "POST", body: JSON.stringify({ consent: true, ...payload }) });
  };

  /* --------------------------------------------- donor identity section --- */

  /**
   * Wire the NIN / vNIN step on the donor form. The rest of the form stays
   * locked until the server issues a verification ticket.
   */
  const bindIdentityCheck = ({ form, onVerified, idField = "nin", nameField = "[name=name]", dobFn = null, buttonLabel = "Verify identity" } = {}) => {
    const panel = document.querySelector("[data-verify-panel]");
    const button = document.querySelector("[data-verify-btn]");
    if (!panel || !button || !document.getElementById(idField)) return;
    const tabs = document.querySelectorAll("[data-id-tab]");
    const idInput = document.getElementById(idField);
    const vninInput = document.getElementById("vnin");
    const locked = document.querySelectorAll("[data-locked]");
    let mode = tabs.length ? "nin" : "raw";
    if (button) button.textContent = buttonLabel;

    const setLocked = (lockedNow) => {
      locked.forEach((el) => {
        el.style.display = lockedNow ? "none" : "";
        el.querySelectorAll("input, select, textarea, button").forEach((f) => { f.disabled = lockedNow; });
      });
      const submit = form.querySelector("[type=submit]");
      if (submit) submit.disabled = lockedNow;
    };
    setLocked(true);

    tabs.forEach((tab) =>
      tab.addEventListener("click", () => {
        mode = tab.dataset.idTab;
        tabs.forEach((t) => t.setAttribute("aria-pressed", String(t === tab)));
        if (vninInput) vninInput.closest(".field").hidden = mode !== "vnin";
        if (idInput) idInput.closest(".field").hidden = mode === "vnin";
      })
    );

    button.addEventListener("click", async () => {
      const useVnin = mode === "vnin" && vninInput;
      const input = useVnin ? vninInput : idInput;
      const identifier = input ? input.value.trim() : "";
      if (!identifier) {
        panel.hidden = false;
        panel.className = "verify-panel err";
        panel.innerHTML = `<p>${useVnin ? "Paste the virtual NIN from the NIMC app." : "Enter the NIN first."}</p>`;
        return;
      }
      const payload = useVnin ? { vnin: identifier } : { nin: identifier.replace(/\D/g, "") };
      const nameEl = nameField ? form.querySelector(nameField) : null;
      payload.name = nameEl ? nameEl.value.trim() : "";
      payload.dob = dobFn ? dobFn() : dobValue(form);
      const phoneEl = form.querySelector("[name=phone]");
      payload.phone = phoneEl ? phoneEl.value.trim() : "";

      button.disabled = true;
      button.textContent = "Checking with NIMC...";
      try {
        const result = await verifyIdentity(payload);
        panel.hidden = false;
        panel.className = "verify-panel ok";
        const isDemo = result.provider === "mock";
        panel.innerHTML = `
          <p class="verify-title">${isDemo ? "Sample lookup passed" : "Identity confirmed"}</p>
          <ul class="checks">${renderChecks(result.checks)}</ul>
          <p class="verify-note">${isDemo
            ? "This matched a sample record, not the NIMC register. Add a provider key to check real NINs."
            : `Checked live via ${Pulsive.escapeHtml(result.provider)} (ref ${Pulsive.escapeHtml(String(result.reference).slice(0, 18))}). We never store the NIN.`}</p>`;
        ticketStore.set("identity", result.ticket);
        setLocked(false);
        if (onVerified) onVerified(result, identifier);
      } catch (err) {
        ticketStore.clear("identity");
        panel.hidden = false;
        panel.className = "verify-panel err";
        panel.innerHTML = `<p>${Pulsive.escapeHtml(err.message)}</p>`;
      } finally {
        button.disabled = false;
        button.textContent = buttonLabel;
      }
    });
  };

  /** Optional location step: resolves state/LGA and distance to a hospital. */
  const bindLocationCheck = ({ button, hospitalId = () => null, claimedState = null, onResolved } = {}) => {
    const panel = document.querySelector("[data-location-panel]");
    if (!button || !panel) return;
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = "Locating you...";
      try {
        const pos = await currentPosition();
        const stateEl = document.querySelector("[name=state]");
        const stateValue = typeof claimedState === "function" ? claimedState() : (claimedState || (stateEl ? stateEl.value : null));
        const result = await verifyLocation({ lat: pos.lat, lon: pos.lon, hospitalId: hospitalId(), claimedState: stateValue });
        panel.hidden = false;
        panel.className = `verify-panel ${result.warning ? "warn" : "ok"}`;
        const rows = [
          ["Resolved", result.location.formatted],
          ["Accuracy", `± ${Math.round(pos.accuracy)} m`],
          ["State matches your form", result.stateMatches === undefined ? "n/a" : result.stateMatches ? "Yes" : "No"],
        ];
        if (result.distanceKm !== undefined) rows.push(["Distance to hospital", `${result.distanceKm} km`]);
        panel.innerHTML = `
          <p class="verify-title">${result.warning ? "Location needs a second look" : "Location confirmed"}</p>
          <ul class="checks">${rows
            .map(([label, detail]) => `<li class="check ok"><span class="check-label">${Pulsive.escapeHtml(label)}</span><span class="check-detail">${Pulsive.escapeHtml(detail)}</span></li>`)
            .join("")}</ul>
          ${result.warning ? `<p class="verify-note">${Pulsive.escapeHtml(result.warning)}</p>` : ""}`;
        if (onResolved) onResolved(result);
      } catch (err) {
        panel.hidden = false;
        panel.className = "verify-panel err";
        panel.innerHTML = `<p>${Pulsive.escapeHtml(err.message)}</p>`;
      } finally {
        button.disabled = false;
        button.textContent = "Use my location";
      }
    });
  };

  /** CAC confirmation step on the hospital form. */
  const bindHospitalCheck = ({ onVerified } = {}) => {
    const panel = document.querySelector("[data-verify-panel]");
    const button = document.querySelector("[data-verify-btn]");
    if (!panel || !button) return;   // not the hospital form; nothing to wire
    const locked = document.querySelectorAll("[data-locked]");
    let ticket = null;

    const setLocked = (lockedNow) => {
      locked.forEach((el) => {
        el.style.display = lockedNow ? "none" : "";
        el.querySelectorAll("input, select, textarea, button").forEach((f) => { f.disabled = lockedNow; });
      });
      const submit = document.querySelector("#hospitalForm [type=submit]");
      if (submit) submit.disabled = lockedNow;
    };
    setLocked(true);

    button.addEventListener("click", async () => {
      const name = document.querySelector("#hospitalForm [name=name]").value.trim();
      const rc = document.querySelector("#hospitalForm [name=cacNumber]").value.replace(/\D/g, "");
      const licenseId = document.querySelector("#hospitalForm [name=licenseId]").value.trim();
      if (!name || !rc) {
        panel.hidden = false;
        panel.className = "verify-panel err";
        panel.innerHTML = "<p>Enter the hospital name and RC number first.</p>";
        return;
      }
      button.disabled = true;
      button.textContent = "Checking CAC register...";
      try {
        const result = await verifyHospitalRecord({ rcNumber: rc, name, licenseId });
        ticket = result.ticket;
        panel.hidden = false;
        panel.className = result.ticket ? "verify-panel ok" : "verify-panel warn";
        const cacDemo = result.provider === "mock";
        panel.innerHTML = `
          <p class="verify-title">${result.ticket ? (cacDemo ? "Sample lookup passed" : "Company confirmed") : "Needs a manual review"}</p>
          <ul class="checks">${renderChecks(result.checks)}</ul>
          <p class="verify-note">${Pulsive.escapeHtml(result.company?.companyName || "")} &middot; status ${Pulsive.escapeHtml(result.company?.status || "unknown")}</p>`;
        if (result.ticket) {
          ticketStore.set("hospital", result.ticket);
        } else {
          ticketStore.clear("hospital");
        }
        if (result.ticket || result.verdict === "review") {
          setLocked(false);
          if (onVerified) onVerified(result);
        }
      } catch (err) {
        panel.hidden = false;
        panel.className = "verify-panel err";
        panel.innerHTML = `<p>${Pulsive.escapeHtml(err.message)}</p>`;
      } finally {
        button.disabled = false;
        button.textContent = "Confirm on CAC register";
      }
    });
  };

  const store = {
    get(key) {
      try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
    },
    set(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
    clear(key) { localStorage.removeItem(key); },
  };

  const urgencyLabel = { critical: "Critical (hours)", week: "This week", scheduled: "Scheduled" };
  const urgencyBadge = { critical: "", week: "neutral", scheduled: "neutral" };

  async function loadMeta() {
    const meta = await api("/api/meta");
    const typeSelect = document.getElementById("filterType");
    const stateSelect = document.getElementById("filterState");
    if (typeSelect && typeSelect.options.length <= 1) {
      meta.bloodTypes.forEach((t) => typeSelect.add(new Option(t, t)));
    }
    if (stateSelect && stateSelect.options.length <= 1) {
      meta.states.forEach((s) => stateSelect.add(new Option(s, s)));
    }
    const bloodPick = document.querySelector("[data-blood-types]");
    if (bloodPick && !bloodPick.children.length) {
      meta.bloodTypes.forEach((t) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "chip";
        b.textContent = t;
        b.setAttribute("aria-pressed", "false");
        b.addEventListener("click", () => {
          bloodPick.querySelectorAll(".chip").forEach((c) => c.setAttribute("aria-pressed", "false"));
          b.setAttribute("aria-pressed", "true");
        });
        bloodPick.appendChild(b);
      });
    }
    const stateSelects = document.querySelectorAll("[data-states]");
    stateSelects.forEach((sel) => {
      if (sel.options.length) return;
      sel.add(new Option("Select your state", ""));
      meta.states.forEach((s) => sel.add(new Option(s, s)));
    });
    return meta;
  }

  async function loadStats() {
    try {
      const s = await api("/api/stats");
      const setCount = (id, value, suffix) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.dataset.count = value;
        el.dataset.suffix = suffix;
        el.textContent = "0" + suffix;
      };
      setCount("statDonors", s.donors, "");
      setCount("statHospitals", s.hospitals, "");
      setCount("statStates", s.states, "");
      const open = document.getElementById("openCount");
      if (open) open.textContent = `${s.openRequests} open, ${s.unitsNeeded} units needed`;
      motion.observe();
      motion.observeCounters();
    } catch { /* stats are decorative, keep the fallback markup */ }
  }

  /** "Oyo" reads as "Oyo State"; "FCT - Abuja" already names its own region. */
  const stateLabel = (s) => (s.includes("-") ? s : `${s} State`);

  function requestCard(r, { showRespond = false, donorId = null } = {}) {
    const el = document.createElement("article");
    el.className = "req";
    el.innerHTML = `
      <span class="badge ${urgencyBadge[r.urgency] || ""}">${escapeHtml(urgencyLabel[r.urgency] || r.urgency)} &middot; ${escapeHtml(r.bloodType)}</span>
      <h3>${escapeHtml(r.hospitalName)}</h3>
      <p class="where">${escapeHtml(stateLabel(r.state))} &middot; ${escapeHtml(r.postedAgo)}</p>
      ${r.notes ? `<p class="notes">${escapeHtml(r.notes)}</p>` : ""}
      <div class="foot">
        <span class="units">${r.unitsNeeded} unit${r.unitsNeeded === 1 ? "" : "s"} still needed${r.unitsFulfilled ? `<small>${r.unitsFulfilled} of ${r.units} already pledged</small>` : ""}</span>
        ${showRespond ? `<button class="btn btn-primary" data-respond="${r.id}">I can donate</button>` : ""}
      </div>`;
    if (showRespond) {
      el.querySelector("[data-respond]").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = "Sending...";
        try {
          await api("/api/donors/respond", {
            method: "POST",
            body: JSON.stringify({ donorId, requestId: r.id }),
          });
          btn.textContent = "Pledged";
          btn.classList.replace("btn-primary", "btn-white");
          if (window.Pulsive && Pulsive.toast) Pulsive.toast("The hospital has been notified. They will confirm your slot.");
        } catch (err) {
          btn.disabled = false;
          btn.textContent = "I can donate";
          Pulsive.toast(err.message, true);
        }
      });
    }
    return el;
  }

  async function renderRequestBoard({ board, typeSelect, stateSelect, showRespond = false, donorId = null }) {
    const host = typeof board === "string" ? document.getElementById(board) : board;
    if (!host) return;
    const type = typeSelect ? document.getElementById(typeSelect) : null;
    const state = stateSelect ? document.getElementById(stateSelect) : null;
    const params = new URLSearchParams();
    if (type && type.value) params.set("bloodType", type.value);
    if (state && state.value) params.set("state", state.value);
    try {
      const list = await api(`/api/requests?${params}`);
      host.innerHTML = "";
      if (!list.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.innerHTML = `<h3>No open requests for this filter</h3><p>Try another blood type or state, or check back soon.</p>`;
        host.appendChild(empty);
        return;
      }
      list.forEach((r) => {
        const card = requestCard(r, { showRespond, donorId });
        card.classList.add("reveal");
        host.appendChild(card);
      });
      motion.observe(host);
    } catch (err) {
      host.innerHTML = `<div class="empty"><h3>Could not load requests</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function toast(message, isError = false) {
    let el = document.getElementById("toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "toast";
      el.className = "notice";
      // Centred with auto margins, not translateX(-50%): the toast animates on
      // transform, and an inline transform would beat the stylesheet.
      Object.assign(el.style, {
        position: "fixed", bottom: "24px", left: "0", right: "0",
        margin: "0 auto", width: "fit-content",
        boxShadow: "0 16px 48px rgba(26,21,23,.16)", zIndex: "50", maxWidth: "90vw",
      });
      document.body.appendChild(el);
    }
    el.className = `notice ${isError ? "err" : "ok"}`;
    el.textContent = message;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 6000);
  }

  /** Wire a form to an API endpoint with inline field errors. */
  function wireForm({ form, endpoint, onSuccess, formatPayload } = {}) {
    if (!form || !endpoint) return;
    const notice = document.querySelector("[data-notice]");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      form.querySelectorAll(".field").forEach((f) => f.classList.remove("invalid"));
      form.querySelectorAll(".error").forEach((n) => n.remove());
      const submit = form.querySelector("[type=submit]");
      const label = submit.textContent;
      submit.disabled = true;
      submit.textContent = "Working...";
      const fd = new FormData(form);
      const payload = formatPayload ? formatPayload(fd) : Object.fromEntries(fd.entries());
      try {
        const result = await api(endpoint, { method: "POST", body: JSON.stringify(payload) });
        if (notice) {
          notice.className = "notice ok";
          notice.hidden = false;
          notice.textContent = "Saved.";
        }
        onSuccess(result, form);
      } catch (err) {
        if (notice) {
          notice.className = "notice err";
          notice.hidden = false;
          notice.textContent = err.message;
        }
        if (err.field) {
          const input = form.querySelector(`[name="${err.field}"]`);
          if (input) {
            const wrap = input.closest(".field") || input.parentElement;
            wrap.classList.add("invalid");
            const msg = document.createElement("div");
            msg.className = "error";
            msg.textContent = err.message;
            wrap.appendChild(msg);
            input.focus();
          }
        }
        submit.disabled = false;
        submit.textContent = label;
      }
    });
  }

  const selectedBloodType = (scope) => {
    const el = document.querySelector((scope ? `${scope} ` : "") + '[data-blood-types] .chip[aria-pressed="true"]');
    return el ? el.textContent.trim() : "";
  };

  return { api, escapeHtml, store, loadMeta, loadVerifyConfig, loadStats, renderRequestBoard, requestCard, toast, wireForm, selectedBloodType, urgencyLabel, stateLabel, motion, buildDob, dobValue, bindLga, ticketStore, renderChecks, currentPosition, verifyIdentity, verifyHospitalRecord, verifyLocation, bindIdentityCheck, bindLocationCheck, bindHospitalCheck };
})();
