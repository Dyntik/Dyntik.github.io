"use strict";
// Dynty Factory web console, universal (factory_ui/1). The page knows no factory semantics: it renders
// the UI document the PC bridge publishes (factory_status.snapshot). Vanilla JS, no build.
// Outbound fetch to Supabase only; ?demo=1 loads demo.json and makes no network calls.
// All text from the database goes in through textContent (never innerHTML).
(function () {
  const CFG = window.FACTORY_CONFIG || {};
  const DEMO = new URLSearchParams(location.search).get("demo") === "1";
  const SESSION_KEY = "td3d_factory_session";
  const SNAP_MS = 5000;
  const CMD_MS = 1500;
  const CMD_MAX_MS = 60000;
  const OFFLINE_MS = 30000;
  const TONES = ["ok", "warn", "bad", "dim"];
  const WIDE = new Set(["table", "text", "chat", "cards", "timeline"]);
  const NS = "http://www.w3.org/2000/svg";

  const S = {
    session: null, snap: null, updatedAt: null, netErr: "", owner: false,
    target: null, targetSince: 0, pollers: [], busy: 0, tabsSig: "", hdrSig: "",
    viewTab: null, panelEls: new Map(), form: new Map(), inflight: new Set(), signCache: new Map(),
    drawers: new Map(), lb: null, recovering: false
  };

  // ---- Small helpers ------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
  const str = (x) => {
    if (x === undefined || x === null) return "";
    return typeof x === "object" ? safeJson(x) : String(x);
  };
  const safeJson = (x) => { try { return JSON.stringify(x, null, 2); } catch (e) { return String(x); } };
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  };
  const toneClass = (t) => (TONES.includes(t) ? "tone-" + t : "");
  const act = (fn) => () => { Promise.resolve().then(fn).catch((e) => toast(e && e.message ? e.message : String(e), "err")); };
  const btnEl = (label, cls, onClick) => {
    const b = el("button", "btn " + (cls || ""), label);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  };
  const parseTs = (s) => Date.parse(String(s).replace(/(\.\d{3})\d+/, "$1"));
  const fmtTime = (s) => { const t = parseTs(s); return isNaN(t) ? "?" : new Date(t).toLocaleString(); };
  const msgOf = (x) => (isObj(x) && x.msg !== undefined && x.msg !== null ? str(x.msg) : "");

  function toast(msg, kind) {
    const t = el("div", "toast " + (kind || ""), msg);
    $("toast").appendChild(t);
    setTimeout(() => t.remove(), 4000);
  }
  function showBusy() { $("busy").hidden = S.busy === 0; }

  // ---- Supabase over fetch -------------------------------------------------------------
  async function parse(res) {
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = text; } }
    if (!res.ok) {
      const m = data && typeof data === "object" ? (data.msg || data.message || data.error_description || data.error) : "";
      throw new Error(String(m || ("HTTP " + res.status)));
    }
    return data;
  }
  async function authCall(path, body) {
    const res = await fetch(CFG.SUPABASE_URL + path, {
      method: "POST",
      headers: { apikey: CFG.SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    return parse(res);
  }
  function loadSession() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY)) || null; } catch (e) { return null; }
  }
  function loginName(d) {
    const u = d.user || {};
    const meta = u.user_metadata || {};
    return String(meta.user_name || meta.preferred_username || meta.full_name || u.email || "");
  }
  function storeSession(d) {
    S.session = {
      access_token: d.access_token,
      refresh_token: d.refresh_token,
      expires_at: Date.now() / 1000 + Number(d.expires_in || 3600),
      login: loginName(d) || (S.session && S.session.login) || ""
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(S.session));
  }
  function clearSession() {
    S.session = null;
    localStorage.removeItem(SESSION_KEY);
  }
  async function refreshSession() {
    if (!S.session || !S.session.refresh_token) return false;
    try {
      storeSession(await authCall("/auth/v1/token?grant_type=refresh_token", { refresh_token: S.session.refresh_token }));
      return true;
    } catch (e) { return false; }
  }
  async function ensureFresh() {
    if (S.session && S.session.expires_at - 60 < Date.now() / 1000) {
      if (!(await refreshSession())) { signOutLocal("Session expired. Sign in again."); throw new Error("Session expired"); }
    }
  }
  async function api(path, o) {
    o = o || {};
    if (S.session) await ensureFresh();
    const headers = {
      apikey: CFG.SUPABASE_PUBLISHABLE_KEY,
      Authorization: "Bearer " + (S.session ? S.session.access_token : CFG.SUPABASE_PUBLISHABLE_KEY)
    };
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    if (o.prefer) headers.Prefer = o.prefer;
    const res = await fetch(CFG.SUPABASE_URL + path, {
      method: o.method || "GET",
      headers,
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      cache: "no-store"
    });
    if (res.status === 401 && S.session && !o.retried) {
      if (await refreshSession()) return api(path, Object.assign({}, o, { retried: true }));
      signOutLocal("Session expired. Sign in again.");
      throw new Error("Session expired");
    }
    return parse(res);
  }
  const rpc = (name, body) => api("/rest/v1/rpc/" + name, { method: "POST", body: body || {} });

  async function signedUrl(path) {
    const hit = S.signCache.get(path);
    if (hit && hit.exp > Date.now()) return hit.url;
    const enc = path.split("/").map(encodeURIComponent).join("/");
    const data = await api("/storage/v1/object/sign/factory/" + enc, { method: "POST", body: { expiresIn: 3600 } });
    const url = CFG.SUPABASE_URL + "/storage/v1" + data.signedURL;
    S.signCache.set(path, { url, exp: Date.now() + 3000 * 1000 });
    return url;
  }

  // ---- Commands: insert a row, poll it for status and result --------------------------------
  async function command(kind, args) {
    if (DEMO) return demoCommand(kind, args || {});
    const rows = await api("/rest/v1/factory_commands", {
      method: "POST", prefer: "return=representation", body: { kind, args: args || {} }
    });
    const id = rows && rows[0] ? rows[0].id : undefined;
    if (id === undefined) throw new Error("Command was not stored");
    const t0 = Date.now();
    S.busy++; showBusy();
    try {
      for (;;) {
        await sleep(CMD_MS);
        const c = (await api("/rest/v1/factory_commands?id=eq." + id + "&select=status,result"))[0];
        if (c && c.status === "done") return c.result;
        if (c && (c.status === "failed" || c.status === "expired")) {
          throw new Error(kind + ": " + c.status + (msgOf(c.result) ? " - " + msgOf(c.result) : ""));
        }
        if (Date.now() - t0 > CMD_MAX_MS) throw new Error(kind + ": no answer from the PC in 60 s (queued)");
      }
    } finally { S.busy--; showBusy(); }
  }
  // One ACTION from the document: the bridge looks the id up in its registry.
  async function sendAction(id, args, label) {
    const res = await command("action", { id, args: args || {} });
    const ok = !(isObj(res) && res.ok === false);
    toast(msgOf(res) || (label + ": done"), ok ? "ok" : "err");
    await pollNow();
    return ok;
  }

  // ---- Snapshot -------------------------------------------------------------------------------
  async function loadSnapshot() {
    if (DEMO) return;
    const rows = await api("/rest/v1/factory_status?id=eq.1&select=snapshot,updated_at");
    const r = rows && rows[0];
    S.snap = r && isObj(r.snapshot) ? r.snapshot : null;
    S.updatedAt = r ? r.updated_at : null;
  }
  async function pollNow() {
    try { await loadSnapshot(); S.netErr = ""; } catch (e) { report(e); return; }
    renderAll();
  }
  function report(e) {
    S.netErr = "connection error: " + (e && e.message ? e.message : String(e));
    renderHeader();
  }
  function tabList() {
    return S.snap && Array.isArray(S.snap.tabs) ? S.snap.tabs.filter(isObj) : [];
  }
  function currentTab(tabs) {
    let id = "";
    try { id = decodeURIComponent(location.hash.slice(1)); } catch (e) { id = ""; }
    return tabs.find((t) => String(t.id) === id) || tabs[0] || null;
  }
  function headerSwitch() {
    const h = S.snap && isObj(S.snap.header) ? S.snap.header : {};
    return isObj(h.switch) ? h.switch : null;
  }
  function switchOn() {
    const sw = headerSwitch();
    return !!sw && sw.on === true;
  }
  function pcOnline() {
    if (DEMO) return true;
    return !!S.updatedAt && (Date.now() - parseTs(S.updatedAt)) <= OFFLINE_MS;
  }
  // The switch shows "switching..." until a snapshot confirms the new state (or 60 s pass).
  function reconcileTarget() {
    if (S.target === null) return;
    if (S.snap && switchOn() === (S.target === "on")) { S.target = null; return; }
    if (Date.now() - S.targetSince > CMD_MAX_MS) { S.target = null; toast("Switch not confirmed by the PC yet", "err"); }
  }
  async function onSwitch() {
    const id = switchOn() ? "factory_off" : "factory_on";
    S.target = id === "factory_on" ? "on" : "off"; S.targetSince = Date.now();
    renderHeader();
    try {
      await sendAction(id, {}, id === "factory_on" ? "Factory on" : "Factory off");
    } catch (e) {
      S.target = null; renderHeader();
      throw e;
    }
  }

  // ---- Header and tabs --------------------------------------------------------------------------
  function offlineBanner() {
    let b = document.getElementById("offline-banner");
    if (!b) {
      b = document.createElement("div");
      b.id = "offline-banner";
      b.className = "offline-banner";
      b.setAttribute("role", "status");
      b.hidden = true;
      document.body.prepend(b);
    }
    return b;
  }
  function agoText(iso) {
    const t = Date.parse(iso || "");
    if (!t) return "unknown";
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    return m < 1 ? "just now" : m + " min ago";
  }
  function renderHeader() {
    reconcileTarget();
    const online = pcOnline();
    const sw = headerSwitch();
    const on = switchOn();
    const switching = S.target !== null;
    const hdr = S.snap && isObj(S.snap.header) ? S.snap.header : {};
    const title = S.snap && S.snap.title ? str(S.snap.title) : "Dynty Factory";
    const status = !S.snap ? "no data yet"
      : (online && hdr.online !== false ? "PC online" : "PC offline, last seen " + fmtTime(S.updatedAt));
    const connText = S.netErr || status;
    const cls = !S.snap ? "" : (S.netErr || status !== "PC online" ? "bad" : "ok");
    const offline = !!S.snap && !(online && hdr.online !== false);
    const banner = offlineBanner();
    banner.hidden = !offline;
    if (offline) banner.textContent = "PC offline - last seen " + agoText(S.updatedAt);
    const sh = document.querySelector(".site-header");
    if (sh) document.documentElement.style.setProperty("--hdr-h", sh.offsetHeight + "px");
    $("doc-title").textContent = title;
    $("conn").textContent = connText;
    $("conn").className = "conn " + cls;
    const sig = JSON.stringify([title, connText, !!sw, on, switching, sw && sw.label, sw && sw.busy_text]);
    if (sig === S.hdrSig) return;
    S.hdrSig = sig;
    const host = $("hswitch");
    if (!sw) { host.replaceChildren(); return; }
    const label = str(sw.label || "FACTORY");
    const b = btnEl(switching ? "switching..." : label + (on ? " ON" : " OFF"),
      "switch " + (switching ? "busy" : (on ? "on" : "off")), act(onSwitch));
    b.disabled = switching;
    b.setAttribute("aria-pressed", String(on));
    if (switching && sw.busy_text) b.title = str(sw.busy_text);
    host.replaceChildren(b);
  }
  function renderTabs(cur, tabs) {
    const nav = $("tabs");
    const sig = JSON.stringify(tabs.map((t) => [t.id, t.title]));
    if (sig !== S.tabsSig) {
      S.tabsSig = sig;
      const reportLink = el("a", "", "Report");
      reportLink.href = "#" + REPORT_TAB;
      reportLink.dataset.tab = REPORT_TAB;
      nav.replaceChildren(...tabs.map((t) => {
        const a = el("a", "", str(t.title || t.id));
        a.href = "#" + encodeURIComponent(str(t.id));
        a.dataset.tab = str(t.id);
        return a;
      }), reportLink);
    }
    const onReport = onReportPage();
    for (const a of nav.children) {
      a.classList.toggle("on", a.dataset.tab === REPORT_TAB ? onReport : !onReport && !!cur && a.dataset.tab === String(cur.id));
    }
  }

  // ---- Daily report (W339-WB): the bridge uploads reports/<day>.html; shown in a script-less iframe ----
  const REPORT_TAB = "daily-report";
  function onReportPage() { return location.hash === "#" + REPORT_TAB || location.hash === "#" + REPORT_TAB + "/all"; }
  function onAllDaysHash() { return location.hash === "#" + REPORT_TAB + "/all"; }
  const REPORT_ALL_PATH = "reports/index.html";
  function isoDay(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function renderReport(host) {
    if (S.viewTab !== REPORT_TAB) {
      S.viewTab = REPORT_TAB; S.panelEls = new Map(); host.replaceChildren();
      window.scrollTo(0, 0);
      const today = isoDay(new Date());
      const day = el("input", "", "");
      day.type = "date"; day.max = today; day.value = today; day.id = "report-day";
      const pick = el("label", "report-pick", "Day ");
      pick.append(day);
      const allBtn = el("button", "btn ghost", "All days");
      allBtn.type = "button";
      allBtn.id = "report-all";
      const refresh = el("button", "btn ghost", "Refresh");
      refresh.type = "button";
      const msg = el("p", "muted report-msg", "");
      const frame = el("iframe", "report-frame");
      // allow-same-origin without allow-scripts: no script runs, but the parent can measure and read the document
      frame.setAttribute("sandbox", "allow-same-origin");
      frame.setAttribute("scrolling", "no");
      frame.title = "Daily factory report";
      frame.addEventListener("load", () => { attachReportLinks(frame); fitReport(frame); });
      S.report = { day, msg, frame, seq: 0, view: "day" };
      day.addEventListener("change", () => loadReport(day.value));
      allBtn.addEventListener("click", () => loadAll());
      refresh.addEventListener("click", () => {
        if (S.report && S.report.view === "all") loadAll(); else loadReport(day.value);
      });
      const bar = el("div", "report-bar", "");
      bar.append(pick, allBtn, refresh);
      const card = el("section", "card report-card");
      card.append(bar, msg, frame);
      host.append(card);
      if (onAllDaysHash()) loadAll(); else loadReport(today);
    }
  }
  // srcdoc frames do not resolve relative links, so the parent handles every click inside the report.
  function attachReportLinks(frame) {
    let d = null;
    try { d = frame.contentDocument; } catch (e) { d = null; }
    if (!d || !d.documentElement || d.__reportLinks) return;
    d.__reportLinks = true;
    d.addEventListener("click", (ev) => {
      const a = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
      if (!a) return;
      ev.preventDefault();
      const href = a.getAttribute("href") || "";
      if (href === "index.html") { loadAll(); return; }
      const m = /^(\d{4}-\d{2}-\d{2})\.html$/.exec(href);
      if (m && S.report) { S.report.day.value = m[1]; loadReport(m[1]); return; }
      if (href.charAt(0) === "#") {
        const target = d.getElementById(href.slice(1));
        if (target && target.scrollIntoView) target.scrollIntoView();
        return;
      }
      window.open(a.href, "_blank", "noopener");
    });
  }
  // The frame has no inner scroll bar: its height follows the report document, the page scrolls.
  function fitReport(frame) {
    if (!frame.isConnected) return;
    let h = 0;
    try {
      const d = frame.contentDocument;
      if (d && d.documentElement) {
        h = Math.max(d.documentElement.scrollHeight, d.body ? d.body.scrollHeight : 0);
      }
    } catch (e) { h = 0; }
    frame.style.height = (h > 0 ? h + 4 : 360) + "px";
  }
  let reportResizeBound = false;
  function bindReportResize() {
    if (reportResizeBound) return;
    reportResizeBound = true;
    window.addEventListener("resize", () => { if (S.report) fitReport(S.report.frame); });
  }
  async function loadReport(day) {
    await loadView("reports/" + day + ".html", "day", day,
      "No report for " + day + " yet. The PC bridge uploads it every 10 minutes.");
  }
  async function loadAll() {
    await loadView(REPORT_ALL_PATH, "all", "All days", "All-days report not uploaded yet");
  }
  async function loadView(path, view, label, missing) {
    bindReportResize();
    const r = S.report;
    if (!r) return;
    const token = ++r.seq;
    r.view = view;
    r.msg.textContent = "Loading " + label + "...";
    if (DEMO) { r.frame.srcdoc = ""; r.msg.textContent = "Demo data: no report."; return; }
    try {
      const res = await fetch(await signedUrl(path), { cache: "no-store" });
      if (!res.ok) throw new Error("status " + res.status);
      const html = await res.text();
      if (token !== r.seq) return;
      r.frame.srcdoc = html;
      const kb = Math.max(1, Math.round(html.length / 1024));
      r.msg.textContent = (view === "day" ? "Report " : "") + label + " (" + kb + " KB)";
    } catch (e) {
      if (token !== r.seq) return;
      r.frame.srcdoc = "";
      r.msg.textContent = missing;
    }
  }

  // ---- Panels: diffed by id; a panel with an input being typed in is never wiped ---------------
  function isEditing(sec) {
    const ae = document.activeElement;
    return !!ae && sec.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName);
  }
  function updatePanel(sec, p) {
    const sig = JSON.stringify(p);
    if (sig === sec._sig) { sec._pending = null; return; }
    if (isEditing(sec)) { sec._pending = p; return; }
    sec._pending = null;
    paintPanel(sec, p);
  }
  function flushPending() {
    for (const sec of S.panelEls.values()) {
      if (sec._pending && !isEditing(sec)) {
        const p = sec._pending;
        sec._pending = null;
        paintPanel(sec, p);
      }
    }
  }
  function renderView() {
    const host = $("view");
    if (onReportPage()) { renderReport(host); return; }
    const tabs = tabList();
    const tab = currentTab(tabs);
    if (!tab) {
      S.viewTab = null; S.panelEls = new Map();
      host.replaceChildren(el("p", "muted", S.snap ? "The PC bridge has no tabs yet." : "The PC bridge has not published a UI yet."));
      return;
    }
    const tid = String(tab.id);
    if (S.viewTab !== tid) {
      S.viewTab = tid; S.panelEls = new Map(); host.replaceChildren();
      window.scrollTo(0, 0);
    }
    const panels = Array.isArray(tab.panels) ? tab.panels.filter(isObj) : [];
    const want = [];
    const seen = new Set();
    panels.forEach((p, i) => {
      const pid = String(p.id !== undefined ? p.id : "p" + i);
      seen.add(pid);
      let sec = S.panelEls.get(pid);
      if (!sec) { sec = el("section", "panel"); S.panelEls.set(pid, sec); }
      sec.dataset.panel = tid + "/" + pid;
      sec.classList.toggle("wide", WIDE.has(str(p.kind)));
      TONES.forEach((t) => sec.classList.toggle("tone-" + t, str(p.tone) === t));
      updatePanel(sec, p);
      want.push(sec);
    });
    for (const [pid, sec] of [...S.panelEls]) {
      if (!seen.has(pid)) { sec.remove(); S.panelEls.delete(pid); }
    }
    want.forEach((sec, i) => { if (host.children[i] !== sec) host.insertBefore(sec, host.children[i] || null); });
    while (host.children.length > want.length) host.lastElementChild.remove();
    if (!want.length) host.append(el("p", "muted", "This tab has no panels."));
  }
  function paintPanel(sec, p) {
    const y = window.scrollY;
    const keep = [...sec.querySelectorAll("[data-scroll]")].map((n) => ({
      top: n.scrollTop, bottom: n.scrollTop + n.clientHeight >= n.scrollHeight - 24
    }));
    const base = sec.dataset.panel;
    // Keep the focused form field (value, caret) across the repaint, so a chat
    // input being typed into is not lost while new messages arrive.
    const live = document.activeElement;
    const fi = live && sec.contains(live) ? [...sec.querySelectorAll("input, textarea, select")].indexOf(live) : -1;
    const fs = fi >= 0 ? { value: live.value, s: live.selectionStart, e: live.selectionEnd } : null;
    const kids = [el("p", "eyebrow", str(p.title || p.id))];
    if (p.note) kids.push(el("p", "note", str(p.note)));
    kids.push(renderBody(p, base));
    const acts = Array.isArray(p.actions) ? p.actions.filter(isObj) : [];
    if (acts.length) kids.push(actionRow(acts, { keyBase: base, scope: "panel", row: null }));
    sec.replaceChildren(...kids);
    sec._sig = JSON.stringify(p);
    const first = !sec._painted;
    sec._painted = true;
    sec.querySelectorAll("[data-scroll]").forEach((n, i) => {
      const k = keep[i];
      if (n.dataset.stick !== undefined && (first || !k || k.bottom)) n.scrollTop = n.scrollHeight;
      else if (k) n.scrollTop = k.top;
    });
    if (fs) {
      const ne = sec.querySelectorAll("input, textarea, select")[fi];
      if (ne) {
        ne.value = fs.value;
        ne.focus({ preventScroll: true });
        if (typeof fs.s === "number") { try { ne.setSelectionRange(fs.s, fs.e); } catch (_) { /* not a text field */ } }
      }
    }
    if (window.scrollY !== y) window.scrollTo(0, y);
  }

  // ---- Panel kinds -----------------------------------------------------------------------------
  function renderBody(p, base) {
    const kind = str(p.kind);
    switch (kind) {
      case "kv": return renderKv(p.data);
      case "table": return renderTable(p.data, base);
      case "text": return renderText(p.data);
      case "bars": return renderBars(p.data);
      case "series": return renderSeries(p.data);
      case "cards": return renderCards(p.data, base);
      case "chat": return renderChat(p.data);
      case "timeline": return renderTimeline(p.data);
      default: return renderUnknown(kind, p.data);
    }
  }
  // Task timeline (W345): rows from bridge_ui.timeline_rows, newest first; RUNNING pinned on top; rows of one
  // step grouped under a collapsible step (newest group open). Status colour: ok, verified, bad, run, dim.
  const TL_TONE = { PASS: "ok", DONE: "ok", PASS_VERIFIED: "verified", FAIL: "bad", CRASH: "bad", RUNNING: "run" };
  function tlRow(r, hideStep) {
    const ev = str(r.event) || "INFO";
    const row = el("div", "tl-row");
    row.append(el("span", "tl-t", str(r.t) || "--:--:--"));
    row.append(el("span", "tl-pill " + (TL_TONE[ev] || "dim"), ev));
    if (!hideStep) {
      const name = str(r.step) + (r.cand ? " " + str(r.cand) : "");
      row.append(el("span", "tl-step", name));
    }
    if (typeof r.dur_s === "number" && ev !== "RUNNING") row.append(el("span", "tl-dur", r.dur_s + " s"));
    if (r.detail) row.append(el("span", "tl-detail", str(r.detail)));
    return row;
  }
  function renderTimeline(data) {
    const rows = (isObj(data) && Array.isArray(data.rows) ? data.rows : []).filter(isObj);
    const wrap = el("div", "tl");
    if (!rows.length) {
      wrap.append(el("div", "tl-empty", "No activity today."));
      return wrap;
    }
    for (const r of rows) if (str(r.event) === "RUNNING") wrap.append(tlRow(r, false));
    const groups = new Map();
    for (const r of rows) {
      if (str(r.event) === "RUNNING") continue;
      const key = str(r.step) || "-";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    let newest = true;
    for (const [step, items] of groups) {
      if (items.length === 1) {
        wrap.append(tlRow(items[0], false));
        continue;
      }
      const det = el("details", "tl-group");
      if (newest) det.open = true;
      newest = false;
      det.append(el("summary", "tl-sum", step + " · " + items.length));
      for (const r of items) det.append(tlRow(r, true));
      wrap.append(det);
    }
    return wrap;
  }
  function renderKv(data) {
    const rows = (Array.isArray(data) ? data : []).filter(isObj);
    const g = el("div", "tiles");
    for (const r of rows) {
      const t = el("div", "tile " + toneClass(r.tone));
      const v = r.value === undefined || r.value === null || r.value === "" ? "-" : str(r.value);
      t.append(el("span", "tile-label", str(r.label)), el("span", "tile-value", r.unit ? v + " " + str(r.unit) : v));
      g.append(t);
    }
    if (!rows.length) g.append(el("p", "muted empty", "Nothing here yet"));
    return g;
  }
  function renderTable(data, base) {
    const d = isObj(data) ? data : {};
    const cols = Array.isArray(d.columns) ? d.columns : [];
    const rows = Array.isArray(d.rows) ? d.rows.filter(Array.isArray) : [];
    const racts = Array.isArray(d.row_actions) ? d.row_actions.filter(isObj) : [];
    if (!rows.length) return el("p", "muted empty", "Nothing here yet");
    const hr = el("tr");
    for (const c of cols) hr.append(el("th", "", str(c)));
    if (racts.length) hr.append(el("th", "", "Actions"));
    const thead = el("thead");
    thead.append(hr);
    const tbody = el("tbody");
    rows.forEach((row, ri) => {
      const tr = el("tr");
      for (const v of row) tr.append(el("td", "", str(v)));
      if (racts.length) {
        const td = el("td", "acts");
        td.append(actionRow(racts, { keyBase: base, scope: "row" + ri, row }));
        tr.append(td);
      }
      tbody.append(tr);
    });
    const t = el("table", "tbl");
    t.append(thead, tbody);
    const wrap = el("div", "tbl-wrap");
    wrap.append(t);
    return wrap;
  }
  function renderText(data) {
    const d = isObj(data) ? data : { text: data };
    const t = el("div", "text" + (d.mono ? " mono" : ""), str(d.text));
    t.dataset.scroll = "";
    return t;
  }
  function renderBars(data) {
    const d = isObj(data) ? data : {};
    const items = (Array.isArray(d.items) ? d.items : []).filter(isObj);
    const max = Math.max(0, ...items.map((i) => num(i.value)));
    const wrap = el("div", "bars");
    for (const it of items) {
      const v = num(it.value);
      const fill = el("span", "bar-fill");
      fill.style.width = (max > 0 ? (Math.max(0, v) / max) * 100 : 0).toFixed(1) + "%";
      const track = el("span", "bar-track");
      track.append(fill);
      const row = el("div", "bar-row");
      row.append(el("span", "bar-label", str(it.label)), track, el("span", "bar-val", String(v) + (d.unit ? " " + str(d.unit) : "")));
      wrap.append(row);
    }
    if (!items.length) wrap.append(el("p", "muted", "No items."));
    return wrap;
  }
  function renderSeries(data) {
    const d = isObj(data) ? data : {};
    const pts = (Array.isArray(d.points) ? d.points : []).map(Number).filter(Number.isFinite);
    const unit = d.unit ? " " + str(d.unit) : "";
    const wrap = el("div", "series");
    const last = pts.length ? String(pts[pts.length - 1]) + unit : "no data";
    wrap.append(el("p", "muted", (d.label ? str(d.label) + ": " : "") + last));
    if (pts.length > 1) {
      const W = 300, H = 64;
      const lo = Math.min(...pts), hi = Math.max(...pts), span = hi - lo || 1;
      const svg = document.createElementNS(NS, "svg");
      svg.setAttribute("viewBox", "0 0 " + W + " " + H);
      svg.setAttribute("preserveAspectRatio", "none");
      svg.setAttribute("class", "spark");
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", str(d.label || "series"));
      const line = document.createElementNS(NS, "polyline");
      line.setAttribute("points", pts.map((v, i) =>
        ((i * W) / (pts.length - 1)).toFixed(1) + "," + (H - 4 - ((v - lo) / span) * (H - 8)).toFixed(1)).join(" "));
      line.setAttribute("fill", "none");
      line.setAttribute("stroke", "currentColor");
      line.setAttribute("stroke-width", "2");
      line.setAttribute("vector-effect", "non-scaling-stroke");
      svg.append(line);
      wrap.append(svg);
    }
    return wrap;
  }
  function imageBox(media, path, alt) {
    if (DEMO) { media.classList.remove("loading"); media.append(el("span", "muted", "demo image: " + path)); return; }
    const img = el("img");
    img.alt = alt;
    img.loading = "lazy";
    img.decoding = "async";
    img.addEventListener("load", () => media.classList.remove("loading"));
    img.addEventListener("error", () => { media.classList.remove("loading"); media.replaceChildren(el("span", "muted", "Image unavailable")); });
    img.addEventListener("click", () => { if (img.src) openLightbox(img.src, alt); });
    media.append(img);
    signedUrl(path).then((u) => { img.src = u; }).catch(() => { media.classList.remove("loading"); media.replaceChildren(el("span", "muted", "Image unavailable")); });
  }
  // Fullscreen lightbox: a native dialog (Esc closes, backdrop click closes), built on first use.
  function openLightbox(src, alt) {
    if (!S.lb) {
      const dlg = document.createElement("dialog");
      dlg.className = "lightbox";
      const img = el("img");
      const close = btnEl("Close", "ghost", () => dlg.close());
      close.classList.add("lb-close");
      dlg.append(close, img);
      dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
      dlg.addEventListener("close", () => img.removeAttribute("src"));
      document.body.append(dlg);
      S.lb = { dlg, img };
    }
    S.lb.img.src = src;
    S.lb.img.alt = alt;
    if (typeof S.lb.dlg.showModal === "function") S.lb.dlg.showModal();
    else S.lb.dlg.setAttribute("open", "");
  }
  function renderCards(data, base) {
    const list = (Array.isArray(data) ? data : []).filter(isObj);
    const grid = el("div", "cards");
    list.forEach((c, ci) => {
      const cid = str(c.id !== undefined ? c.id : ci);
      const node = el("article", "mcard");
      if (c.image) {
        const media = el("div", "media" + (DEMO ? "" : " loading"));
        imageBox(media, str(c.image), str(c.title || cid));
        node.append(media);
      }
      node.append(el("h3", "", str(c.title || cid)));
      if (c.subtitle) node.append(el("p", "muted", str(c.subtitle)));
      const badges = Array.isArray(c.badges) ? c.badges : [];
      if (badges.length) {
        const bw = el("div", "badges");
        for (const b of badges) {
          const o = isObj(b);
          bw.append(el("span", "badge " + (o ? toneClass(b.tone) : ""), str(o ? (b.text !== undefined ? b.text : b.label) : b)));
        }
        node.append(bw);
      }
      const acts = (Array.isArray(c.actions) ? c.actions : []).filter(isObj);
      if (acts.length) node.append(actionRow(acts, { keyBase: base, scope: "card" + cid, row: null }));
      grid.append(node);
    });
    if (!list.length) grid.append(el("p", "muted empty", "Nothing here yet"));
    return grid;
  }
  function renderChat(data) {
    const d = isObj(data) ? data : {};
    const msgs = (Array.isArray(d.messages) ? d.messages : []).filter(isObj);
    const log = el("div", "log");
    log.dataset.scroll = "";
    log.dataset.stick = "";
    log.setAttribute("aria-live", "polite");
    for (const m of msgs) {
      const at = m.at ? (isNaN(parseTs(m.at)) ? str(m.at) : fmtTime(m.at)) : "";
      const row = el("div", "msg " + cssWord(m.role));
      row.append(el("span", "who", str(m.role || "") + (at ? " · " + at : "")), el("span", "txt", str(m.text)));
      log.append(row);
    }
    if (!msgs.length) log.append(el("p", "muted", "No messages yet."));
    return log;
  }
  function renderUnknown(kind, data) {
    const d = el("details", "unknown");
    d.append(el("summary", "", "Unknown panel kind: " + (kind || "?")));
    const pre = el("div", "text mono", safeJson(data));
    pre.dataset.scroll = "";
    d.append(pre);
    return d;
  }
  function cssWord(s) { return String(s || "").replace(/[^A-Za-z0-9_-]/g, ""); }

  // ---- Actions: buttons, or an inline form when the action has fields --------------------------------
  function subst(v, row) {
    if (!row) return v;
    if (typeof v === "string") {
      const whole = /^\{row\.(\d+)\}$/.exec(v);
      if (whole) { const x = row[Number(whole[1])]; return x === undefined ? null : x; }
      return v.replace(/\{row\.(\d+)\}/g, (_, n) => str(row[Number(n)]));
    }
    if (Array.isArray(v)) return v.map((x) => subst(x, row));
    if (isObj(v)) {
      const o = {};
      for (const k of Object.keys(v)) o[k] = subst(v[k], row);
      return o;
    }
    return v;
  }
  // One button row per panel or card. Actions with fields open an inline drawer under the row;
  // only one drawer per row is open at a time (S.drawers keeps the open one across repaints).
  function actionRow(acts, ctx) {
    const wrap = el("div", "action-wrap");
    const box = el("div", "actions");
    const group = ctx.keyBase + "|" + ctx.scope;
    const drawers = [];
    const setOpen = (key) => {
      if (key) S.drawers.set(group, key); else S.drawers.delete(group);
      drawers.forEach((d) => d.sync());
    };
    for (const a of acts) {
      const fields = Array.isArray(a.fields) ? a.fields.filter(isObj) : [];
      if (!fields.length) { box.append(makeButton(a, ctx)); continue; }
      const d = makeDrawer(a, ctx, fields, group, setOpen);
      drawers.push(d);
      box.append(d.btn);
    }
    wrap.append(box, ...drawers.map((d) => d.form));
    return wrap;
  }
  function actionClass(a) {
    return a.style === "primary" ? "primary" : (a.style === "danger" ? "danger" : "");
  }
  function askConfirm(a) {
    return !a.confirm || window.confirm(str(a.confirm));
  }
  function makeButton(a, ctx) {
    const label = str(a.label || a.id || "Run");
    const base = subst(isObj(a.args) ? a.args : {}, ctx.row);
    const keyBase = ctx.keyBase + "|" + ctx.scope + "|" + str(a.id);
    const b = btnEl(label, actionClass(a), () => {
      if (!askConfirm(a)) return;
      act(() => fire(a, base, b, keyBase))();
    });
    b.disabled = S.inflight.has(keyBase);
    return b;
  }
  // Drawer = fields + Send + Cancel. The toggle button sits in the row; the form is shown under it.
  function makeDrawer(a, ctx, fields, group, setOpen) {
    const label = str(a.label || a.id || "Run");
    const cls = actionClass(a);
    const base = subst(isObj(a.args) ? a.args : {}, ctx.row);
    const keyBase = ctx.keyBase + "|" + ctx.scope + "|" + str(a.id);
    const btn = btnEl(label, "drawer-btn " + cls);
    btn.setAttribute("aria-expanded", "false");
    const form = el("form", "drawer");
    form.noValidate = true;
    form.hidden = true;
    form.dataset.key = keyBase;
    for (const f of fields) form.append(fieldEl(f, keyBase));
    const send = btnEl(label, cls);
    send.type = "submit";
    const cancel = btnEl("Cancel", "ghost", () => setOpen(null));
    const row = el("div", "actions drawer-acts");
    row.append(send, cancel);
    form.append(row);
    const sync = () => {
      const open = S.drawers.get(group) === keyBase;
      form.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
      btn.classList.toggle("is-open", open);
      send.disabled = S.inflight.has(keyBase);
    };
    btn.addEventListener("click", () => {
      const open = S.drawers.get(group) === keyBase;
      setOpen(open ? null : keyBase);
      if (!open) { const f = form.querySelector("input, textarea, select"); if (f) f.focus(); }
    });
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") setOpen(null); });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!askConfirm(a)) return;
      const args = Object.assign({}, base, collectFields(form, fields));
      act(async () => { if (await fire(a, args, send, keyBase)) { resetLive(keyBase, fields); setOpen(null); } })();
    });
    sync();
    return { btn, form, sync };
  }
  async function fire(a, args, btnNode, keyBase) {
    if (S.inflight.has(keyBase)) return false;
    S.inflight.add(keyBase);
    if (btnNode) btnNode.disabled = true;
    try {
      return await sendAction(str(a.id), args, str(a.label || a.id));
    } finally {
      S.inflight.delete(keyBase);
      if (btnNode) btnNode.disabled = false;
    }
  }
  function fieldEl(f, keyBase) {
    const name = str(f.name);
    const type = str(f.type || "text");
    const key = keyBase + "|" + name;
    const lab = el("label", "fld" + (type === "toggle" ? " fld-toggle" : ""));
    const caption = el("span", "", str(f.label || name));
    let input;
    if (type === "select") {
      input = el("select");
      for (const o of Array.isArray(f.options) ? f.options : []) {
        const val = isObj(o) ? o.value : o;
        const op = el("option", "", str(isObj(o) && o.label !== undefined ? o.label : val));
        op.value = str(val);
        input.append(op);
      }
    } else if (type === "textarea") {
      input = el("textarea");
      input.rows = 4;
    } else {
      input = el("input");
      input.type = type === "number" ? "number" : (type === "toggle" ? "checkbox" : "text");
    }
    input.name = name;
    const saved = S.form.has(key) ? S.form.get(key) : f.value;
    if (type === "toggle") input.checked = saved === true;
    else if (saved !== undefined && saved !== null) input.value = str(saved);
    const remember = () => S.form.set(key, type === "toggle" ? input.checked : input.value);
    input.addEventListener("input", remember);
    input.addEventListener("change", remember);
    if (type === "toggle") lab.append(input, caption);
    else lab.append(caption, input);
    return lab;
  }
  function collectFields(form, fields) {
    const out = {};
    for (const f of fields) {
      const name = str(f.name);
      const inp = name ? form.elements.namedItem(name) : null;
      if (!inp) continue;
      const type = str(f.type || "text");
      if (type === "toggle") out[name] = !!inp.checked;
      else if (type === "number") { const v = inp.value.trim(); out[name] = v === "" ? null : Number(v); }
      else out[name] = inp.value;
    }
    return out;
  }
  // Clears the live form after a successful send (the panel may have been repainted meanwhile).
  function resetLive(keyBase, fields) {
    const form = [...document.querySelectorAll("form.inline-form")].find((f) => f.dataset.key === keyBase);
    for (const f of fields) {
      const name = str(f.name);
      S.form.delete(keyBase + "|" + name);
      const inp = form && name ? form.elements.namedItem(name) : null;
      if (!inp) continue;
      if (inp.type === "checkbox") inp.checked = f.value === true;
      else inp.value = f.value === undefined || f.value === null ? "" : str(f.value);
    }
  }

  // ---- Render all -----------------------------------------------------------------------------------
  function renderAll() {
    const tabs = tabList();
    renderHeader();
    renderTabs(currentTab(tabs), tabs);
    renderView();
  }

  // ---- Auth gate (owner sign-in, claim once) ---------------------------------------------------------
  function resetView() {
    S.snap = null; S.viewTab = null; S.panelEls = new Map(); S.tabsSig = ""; S.hdrSig = "";
    $("view").replaceChildren();
    $("hswitch").replaceChildren();
    $("tabs").replaceChildren();
  }
  function stopPolling() {
    S.pollers.forEach((id) => clearInterval(id));
    S.pollers = [];
  }
  function showAuth(msg) {
    stopPolling();
    resetView();
    $("view").hidden = true;
    $("tabs").hidden = true;
    $("auth").hidden = false;
    const recovering = !!S.session && !!S.recovering;
    document.body.classList.toggle("signin-screen", !S.session || recovering);
    $("signout").hidden = !S.session;
    $("signin-box").hidden = !!S.session;
    $("recovery-box").hidden = !recovering;
    $("claim-box").hidden = !S.session || recovering;
    $("auth-msg").textContent = msg || "";
    renderHeader();
  }

  // E-mail + password sign-in and password reset. Reset links come back as tokens in the URL hash
  // (implicit flow, no PKCE), so they open on any device.
  const RECOVER_REDIRECT = "https://dyntik.github.io/factory/";
  const RECOVERY_KEY = "td3d_factory_recovery";
  const MIN_PASSWORD = 10;
  const authAct = (fn) => { Promise.resolve().then(fn).catch((e) => { $("auth-msg").textContent = e && e.message ? e.message : String(e); }); };
  function setRecovering(on) {
    S.recovering = !!on;
    if (on) sessionStorage.setItem(RECOVERY_KEY, "1");
    else sessionStorage.removeItem(RECOVERY_KEY);
  }
  async function signInPassword(email, password) {
    storeSession(await authCall("/auth/v1/token?grant_type=password", { email, password }));
  }
  async function requestReset(email) {
    const res = await fetch(CFG.SUPABASE_URL + "/auth/v1/recover?redirect_to=" + encodeURIComponent(RECOVER_REDIRECT), {
      method: "POST",
      headers: { apikey: CFG.SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ email })
    });
    await parse(res);
  }
  async function setNewPassword(password) {
    const res = await fetch(CFG.SUPABASE_URL + "/auth/v1/user", {
      method: "PUT",
      headers: {
        apikey: CFG.SUPABASE_PUBLISHABLE_KEY,
        "Content-Type": "application/json",
        Authorization: "Bearer " + S.session.access_token
      },
      body: JSON.stringify({ password })
    });
    await parse(res);
  }
  // Recovery, signup, magic link and invite return tokens in the hash: take them once, then clean the URL.
  // Returns true when the hash was a password-recovery link (sets S.recovering).
  function takeHashSession() {
    const raw = location.hash.replace(/^#/, "");
    if (!raw) return false;
    const p = new URLSearchParams(raw);
    if (p.get("error") || p.get("error_description")) {
      history.replaceState(null, "", location.pathname + location.search);
      throw new Error(p.get("error_description") || p.get("error") || "Link failed. Start again.");
    }
    if (!p.get("access_token") || !p.get("refresh_token")) return false;
    storeSession({ access_token: p.get("access_token"), refresh_token: p.get("refresh_token"), expires_in: p.get("expires_in") });
    history.replaceState(null, "", location.pathname + location.search);
    const recovery = p.get("type") === "recovery";
    if (recovery) setRecovering(true);
    return recovery;
  }
  function signOutLocal(msg) {
    setRecovering(false);
    clearSession();
    S.owner = false;
    showAuth(msg);
  }
  function startPolling() {
    stopPolling();
    $("auth").hidden = true;
    document.body.classList.remove("signin-screen");
    $("view").hidden = false;
    $("tabs").hidden = false;
    $("signout").hidden = false;
    pollNow();
    S.pollers.push(setInterval(pollNow, SNAP_MS));
  }
  async function gate() {
    if (!S.session) return showAuth("");
    let owner;
    try { owner = await rpc("factory_is_owner"); } catch (e) { return showAuth(e.message); }
    S.owner = owner === true;
    if (!S.owner) return showAuth("Signed in as " + (S.session.login || "your account") + ". This account is not the owner yet: run factory_setup.bat on your PC once.");
    startPolling();
  }

  // ---- Demo (?demo=1): demo.json, no network -------------------------------------------------------------
  async function loadDemo() {
    const res = await fetch("demo.json", { cache: "no-store" });
    S.snap = await parse(res);
    S.updatedAt = new Date().toISOString();
  }
  function demoCommand(kind, args) {
    const id = str(args.id);
    if (kind === "action" && (id === "factory_on" || id === "factory_off") && headerSwitch()) {
      headerSwitch().on = id === "factory_on";
    }
    return { ok: true, msg: "demo, nothing sent: " + (kind === "action" ? id : kind) };
  }

  // ---- Wiring ------------------------------------------------------------------------------------------
  function bind() {
    window.addEventListener("hashchange", renderAll);
    $("claim-form").addEventListener("submit", (e) => {
      e.preventDefault();
      act(async () => {
        const token = $("claim-token").value.trim();
        if (!token) throw new Error("Enter the claim token");
        await rpc("factory_claim", { token });
        $("claim-token").value = "";
        await gate();
      })();
    });
    $("signin-form").addEventListener("submit", (e) => {
      e.preventDefault();
      authAct(async () => {
        const email = $("signin-email").value.trim();
        const password = $("signin-password").value;
        if (!email || !password) throw new Error("Enter your e-mail and password");
        await signInPassword(email, password);
        $("signin-password").value = "";
        await gate();
      });
    });
    $("forgot-link").addEventListener("click", () => authAct(async () => {
      const email = $("signin-email").value.trim();
      if (!email) throw new Error("Enter your e-mail first, then press Forgot password.");
      await requestReset(email);
      $("auth-msg").textContent = "If the address is the owner's, a reset link was sent.";
    }));
    $("recovery-form").addEventListener("submit", (e) => {
      e.preventDefault();
      authAct(async () => {
        const first = $("new-password").value;
        const second = $("new-password2").value;
        if (first.length < MIN_PASSWORD) throw new Error("Use at least " + MIN_PASSWORD + " characters.");
        if (first !== second) throw new Error("The two passwords must match.");
        await setNewPassword(first);
        $("new-password").value = "";
        $("new-password2").value = "";
        setRecovering(false);
        toast("Password set", "ok");
        await gate();
      });
    });
    $("signout").addEventListener("click", () => signOutLocal("Signed out."));
    $("view").addEventListener("focusout", () => setTimeout(flushPending, 0));
  }

  function boot() {
    bind();
    if (DEMO) {
      document.body.classList.add("demo");
      $("demo-note").hidden = false;
      $("view").hidden = false;
      $("tabs").hidden = false;
      loadDemo().then(renderAll).catch((e) => {
        $("demo-note").textContent = "Demo not loaded (" + (e && e.message ? e.message : e) + "). Open the folder over http or from the same folder.";
      });
      return;
    }
    S.recovering = sessionStorage.getItem(RECOVERY_KEY) === "1";
    try {
      takeHashSession();
    } catch (e) {
      clearSession();
      setRecovering(false);
      return showAuth(e && e.message ? e.message : "Link failed. Start again.");
    }
    S.session = loadSession();
    if (!S.session) {
      setRecovering(false);
      return showAuth("");
    }
    if (S.recovering) return showAuth("");
    return gate();
  }

  boot();
})();
