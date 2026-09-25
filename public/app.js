/* Pulsive frontend helpers - no framework, no build step. */
const Pulsive = (() => {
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
    if (typeSelect && !typeSelect.options.length) {
      meta.bloodTypes.forEach((t) => typeSelect.add(new Option(t, t)));
    }
    if (stateSelect && !stateSelect.options.length) {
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
      const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      set("statDonors", s.donors.toLocaleString("en-NG") + "+");
      set("statHospitals", String(s.hospitals));
      set("statStates", String(s.states));
      const open = document.getElementById("openCount");
      if (open) open.textContent = `${s.openRequests} open, ${s.unitsNeeded} units needed`;
    } catch { /* stats are decorative, keep the fallback markup */ }
  }

  function requestCard(r, { showRespond = false, donorId = null } = {}) {
    const el = document.createElement("article");
    el.className = "req";
    el.innerHTML = `
      <span class="badge ${urgencyBadge[r.urgency] || ""}">${escapeHtml(urgencyLabel[r.urgency] || r.urgency)} &middot; ${escapeHtml(r.bloodType)}</span>
      <h3>${escapeHtml(r.hospitalName)}</h3>
      <p class="where">${escapeHtml(r.state)} state &middot; ${escapeHtml(r.postedAgo)}</p>
      ${r.notes ? `<p class="notes">${escapeHtml(r.notes)}</p>` : ""}
      <div class="foot">
        <span class="units">${r.unitsNeeded} unit${r.unitsNeeded === 1 ? "" : "s"} needed<small>${r.unitsFulfilled} of ${r.units} pledged</small></span>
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
      list.forEach((r) => host.appendChild(requestCard(r, { showRespond, donorId })));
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
      Object.assign(el.style, {
        position: "fixed", bottom: "24px", left: "50%", transform: "translateX(-50%)",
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
  function wireForm({ form, endpoint, onSuccess, formatPayload }) {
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

  return { api, escapeHtml, store, loadMeta, loadStats, renderRequestBoard, requestCard, toast, wireForm, selectedBloodType, urgencyLabel };
})();
