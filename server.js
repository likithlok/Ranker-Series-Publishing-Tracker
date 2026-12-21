// Ranker Series Publishing Tracker - small web server for Render.
// It serves the page, checks the team password, and passes reads/saves
// to two Power Automate flows that read/write tblUpdate in the Excel file.
// No packages needed: plain Node 18+.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const FLOW_GET_URL = process.env.FLOW_GET_URL || "";
const FLOW_SAVE_URL = process.env.FLOW_SAVE_URL || "";
const FLOW_SETTINGS_URL = process.env.FLOW_SETTINGS_URL || "";  // third flow: keeps admin settings (owners, not planned, plan dates) in tblSettings in Excel
// ---------- who can sign in, and what they may change ----------
// Set these in Render > Environment. Leave a department's password empty to turn that login off.
const TEAM_PASSWORD = process.env.TEAM_PASSWORD || "";                 // older setting: acts as the admin password
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || TEAM_PASSWORD || "ranker";
const DEPT_PASSWORDS = {
  Physics: process.env.PHYSICS_PASSWORD || "", Chemistry: process.env.CHEMISTRY_PASSWORD || "",
  Biology: process.env.BIOLOGY_PASSWORD || "", Mathematics: process.env.MATHEMATICS_PASSWORD || "", DTP: process.env.DTP_PASSWORD || "" };
// Optional personal logins: MEMBER_PASSWORDS = "Muralikrishna=pw1; Santoshi=pw2" (name exactly as in the owner list).
// A member can change only the steps they own, in any subject.
const MEMBERS = Object.fromEntries(String(process.env.MEMBER_PASSWORDS || "").split(/[;\n]/).map(x => x.trim()).filter(Boolean)
  .map(x => { const i = x.lastIndexOf("="); return [x.slice(0, i).trim(), x.slice(i + 1).trim()]; }).filter(([n, pw]) => n && pw));
const VIEW_PASSWORD = process.env.VIEW_PASSWORD || "";                 // optional password for view-only access
const VIEW_KEY = process.env.VIEW_KEY || "";                           // secret part of the view-only link: https://<site>/?key=<VIEW_KEY>
// Changing any password signs everyone out (the session key is built from them).
const SECRET = process.env.SESSION_SECRET || crypto.createHash("sha256")
  .update(["rs", ADMIN_PASSWORD, VIEW_PASSWORD, VIEW_KEY, ...Object.values(DEPT_PASSWORDS), ...Object.values(MEMBERS)].join("|")).digest("hex");
const COL_CODE = { "T AI QC": "T1", "T SME Review": "T2", "T Correction": "T3", "T Final Setting": "T4", "O AI QC": "O1", "O SME Review": "O2", "O Correction": "O3",
  "O PDF QC": "O4", "O CMS Corrections": "O5", "O QR Placement": "OQ", "O Print Ready": "O6",
  "Book ID & QR": "BQ", "Cover Page": "F1", "Full Book QC": "F2", "Ready for Publishing": "F3" };
const DTP_COLS = ["T Final Setting", "O QR Placement", "O Print Ready"];
const CHAPTER_COLS = ["T AI QC", "T SME Review", "T Correction", "T Final Setting", "O AI QC", "O SME Review", "O Correction", "O PDF QC", "O CMS Corrections", "O QR Placement", "O Print Ready"];
function roleFor(password) {
  if (!password) return null;
  const eq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  if (eq(password, ADMIN_PASSWORD)) return "admin";
  for (const [d, pw] of Object.entries(DEPT_PASSWORDS)) if (pw && eq(password, pw)) return "dept:" + d;
  for (const [n, pw] of Object.entries(MEMBERS)) if (eq(password, pw)) return "member:" + n;
  if (VIEW_PASSWORD && eq(password, VIEW_PASSWORD)) return "view";
  return null;
}
function canEdit(role, id, col) {
  if (role === "admin") return true;
  const pe = (effectivePlan()[id] || {})[COL_CODE[col]] || [];
  if (pe[2] === "np") return false;
  if (role && role.startsWith("member:")) return pe[1] === role.slice(7);
  if (!role || !role.startsWith("dept:")) return false;
  const dept = role.slice(5), m = PLAN.rows.find(r => r.ID === id);
  if (!m || m.Book) return false;   // book steps: admin, or the person who owns the step
  if (dept === "DTP") return DTP_COLS.includes(col);
  return m.Subject === dept && CHAPTER_COLS.includes(col);
}
const roleLabel = r => r === "admin" ? "Admin" : r === "view" ? "View only" : r && r.startsWith("member:") ? r.slice(7) : r && r.startsWith("dept:") ? (r.slice(5) === "DTP" ? "DTP team" : r.slice(5) + " team") : "";
const DATABASE_URL = process.env.DATABASE_URL || "";
const EXCEL = !!(FLOW_GET_URL && FLOW_SAVE_URL);
// Where dates are kept: "excel" (through the flows), "db" (Render Postgres, temporary) or "demo" (memory only).
const MODE = EXCEL ? "excel" : DATABASE_URL ? "db" : "demo";
const DEMO = MODE === "demo";

const PLAN = JSON.parse(fs.readFileSync(path.join(__dirname, "plan.json"), "utf8"));
const DATE_COLS = ["T AI QC", "T SME Review", "T Correction", "T Final Setting",
  "O AI QC", "O SME Review", "O Correction", "O PDF QC", "O CMS Corrections", "O QR Placement", "O Print Ready",
  "Book ID & QR", "Cover Page", "Full Book QC", "Ready for Publishing"];
const IDS = new Set(PLAN.rows.map(r => r.ID));

// ---------- admin settings: step owners, steps not planned, planned dates ----------
// Owners are kept per subject and step, with one name for NEET and one for JEE, like the Setup tab in Excel.
const BASE_OWNERS = {};   // "Physics|T1" -> { NEET: "...", JEE: "..." }
const BASE_DATES = {};    // "NEET|1" -> { T1: "2026-12-11", ... }  (every chapter of a module shares the step's planned date)
for (const r of PLAN.rows) for (const [code, v] of Object.entries(PLAN.plan[r.ID] || {})) {
  const k = r.Subject + "|" + code; BASE_OWNERS[k] = BASE_OWNERS[k] || {}; BASE_OWNERS[k][r.Exam] = v[1];
  const b = r.Exam + "|" + r.Module; BASE_DATES[b] = BASE_DATES[b] || {}; BASE_DATES[b][code] = v[0];
}
const SETTINGS = { owners: {}, notplanned: {}, plandates: {} };
let effCache = null;
function ownerOf(subject, code, exam) { const o = SETTINGS.owners[subject + "|" + code]; return (o && o[exam]) || (BASE_OWNERS[subject + "|" + code] || {})[exam] || ""; }
function planDate(exam, module, code) { const o = SETTINGS.plandates[exam + "|" + module]; return (o && o[code]) || (BASE_DATES[exam + "|" + module] || {})[code] || ""; }
const isNotPlanned = (subject, code, exam) => !!SETTINGS.notplanned[subject + "|" + code + "|" + exam];
function effectivePlan() {
  if (effCache) return effCache;
  const out = {};
  for (const r of PLAN.rows) { out[r.ID] = {};
    for (const code of Object.keys(PLAN.plan[r.ID] || {})) {
      const e = [planDate(r.Exam, r.Module, code), ownerOf(r.Subject, code, r.Exam)];
      if (isNotPlanned(r.Subject, code, r.Exam)) e.push("np");
      out[r.ID][code] = e; } }
  return (effCache = out);
}
function effectiveSignoff() { const o = {}; for (const b of Object.keys(BASE_DATES)) o[b] = planDate(...b.split("|"), "F3"); return o; }
// Settings saved before each subject became its own book used "All subjects"; spread them to every subject.
const BOOK_SUBJECTS = [...new Set(PLAN.rows.filter(r => r.Book).map(r => r.Subject))];
function expandAllSubjects(key, obj) {
  if (!obj || typeof obj !== "object") return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!k.startsWith("All subjects|")) { out[k] = v; continue; }
    for (const sb of BOOK_SUBJECTS) { const nk = sb + k.slice("All subjects".length); if (!(nk in obj)) out[nk] = v; }
  }
  return out;
}
function applySettings(obj) { for (const k of Object.keys(SETTINGS)) if (obj && obj[k] && typeof obj[k] === "object") SETTINGS[k] = k === "plandates" ? obj[k] : expandAllSubjects(k, obj[k]); effCache = null; }
function ownersTable() {
  return Object.keys(BASE_OWNERS).map(k => { const [subject, code] = k.split("|");
    return { key: k, subject, code, NEET: BASE_OWNERS[k].NEET !== undefined ? ownerOf(subject, code, "NEET") : null, JEE: BASE_OWNERS[k].JEE !== undefined ? ownerOf(subject, code, "JEE") : null }; });
}

// ---------- dates ----------
const EPOCH = Date.UTC(1899, 11, 30);
function toIso(v) {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v))) {
    const d = new Date(EPOCH + Math.floor(Number(v)) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(v);
  return isNaN(d) ? "" : d.toISOString().slice(0, 10);
}
function toSerial(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return String(Math.round((Date.UTC(y, m - 1, d) - EPOCH) / 86400000));
}
function nowIST() {
  return new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 16).replace("T", " ");
}

// ---------- data access ----------
function blankRow(id) {
  const o = { ID: id, "Current status": "", "Updated by": "", "Updated at": "" };
  DATE_COLS.forEach(c => (o[c] = ""));
  const sd = (PLAN.seed || {})[id];
  if (sd) { Object.entries(sd.values || {}).forEach(([c, v]) => (o[c] = toSerial(v))); o["Current status"] = sd.hold || ""; }
  return o;
}
let demoRows = PLAN.rows.map(r => blankRow(r.ID));

// ---------- temporary database (Render Postgres) ----------
let pool = null;
let poolReady = null;
async function db() {
  if (poolReady) return poolReady;
  poolReady = openDb().catch(e => { poolReady = null; pool = null; throw new Error("Can't reach the database: " + e.message); });
  return poolReady;
}
async function openDb() {
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: DATABASE_URL, ssl: /render\.com|sslmode=require/.test(DATABASE_URL) ? { rejectUnauthorized: false } : false, max: 3 });
  pool.on("error", e => console.error("Database connection dropped (will reconnect):", e.message));
  await pool.query("CREATE TABLE IF NOT EXISTS tracker_rows (id TEXT PRIMARY KEY, data JSONB NOT NULL)");
  await pool.query("CREATE TABLE IF NOT EXISTS tracker_log (id SERIAL PRIMARY KEY, data JSONB NOT NULL)");
  await pool.query("CREATE TABLE IF NOT EXISTS tracker_settings (key TEXT PRIMARY KEY, data JSONB NOT NULL)");
  for (const r of PLAN.rows) await pool.query("INSERT INTO tracker_rows (id, data) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [r.ID, blankRow(r.ID)]);
  // One-time move: book steps saved on the old one-book-per-module rows go to each subject's own book.
  const BOOK_COLS = ["Book ID & QR", "Cover Page", "Full Book QC", "Ready for Publishing"];
  for (const [oldId, newIds] of Object.entries(PLAN.oldBookRows || {})) {
    const { rows: o } = await pool.query("SELECT data FROM tracker_rows WHERE id = $1", [oldId]);
    if (!o[0] || !BOOK_COLS.some(c => o[0].data[c])) continue;
    for (const nid of newIds) {
      const { rows: n } = await pool.query("SELECT data FROM tracker_rows WHERE id = $1", [nid]);
      if (!n[0] || BOOK_COLS.some(c => n[0].data[c])) continue;
      const d = { ...n[0].data }; for (const c of BOOK_COLS) d[c] = o[0].data[c] || "";
      await pool.query("UPDATE tracker_rows SET data = $2 WHERE id = $1", [nid, d]);
    }
    await pool.query("UPDATE tracker_rows SET data = data || '{\"Moved\":\"yes\"}'::jsonb WHERE id = $1", [oldId]);
    for (const c of BOOK_COLS) await pool.query(`UPDATE tracker_rows SET data = jsonb_set(data, '{${c}}', '""') WHERE id = $1`, [oldId]);
  }
  return pool;
}
async function dbRows() { const { rows } = await (await db()).query("SELECT data FROM tracker_rows"); return rows.map(r => r.data); }
let cache = null, cacheAt = 0;

function normalise(list) {
  return list.filter(r => IDS.has(r.ID)).map(r => {
    const o = { ID: r.ID, hold: r["Current status"] || r["On hold at"] || "", by: r["Updated by"] || "", at: r["Updated at"] || "" };
    DATE_COLS.forEach(c => (o[c] = toIso(r[c])));
    return o;
  });
}

async function callFlow(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Flow answered ${res.status}: ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; }
}

// ---------- activity log ----------
const META = Object.fromEntries(PLAN.rows.map(r => [r.ID, r]));
const STEP_LABEL = {
  "T AI QC": "Theory · AI QC", "T SME Review": "Theory · SME Review", "T Correction": "Theory · Correction", "T Final Setting": "Theory · Final Setting",
  "O AI QC": "Objective · AI QC", "O SME Review": "Objective · SME Review", "O Correction": "Objective · Correction", "O PDF QC": "Objective · PDF QC",
  "O CMS Corrections": "Objective · CMS Corrections", "O QR Placement": "Objective · QR Code Placement", "O Print Ready": "Objective · Print Ready",
  "Book ID & QR": "Book ID & QR Code Generation",
  "Cover Page": "Add Cover Page", "Full Book QC": "Full Book QC", "Ready for Publishing": "Ready for Publishing" };
const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const nice = iso => iso ? `${+iso.slice(8, 10)} ${MON[+iso.slice(5, 7) - 1]}` : "";
function describe(before, after) {
  const out = [];
  for (const c of DATE_COLS) {
    const a = before[c] || "", b = after[c] || "";
    if (a === b) continue;
    out.push(!a ? `${STEP_LABEL[c]} done ${nice(b)}` : !b ? `${STEP_LABEL[c]} date cleared (was ${nice(a)})` : `${STEP_LABEL[c]}: ${nice(a)} → ${nice(b)}`);
  }
  if ((before.hold || "") !== (after.hold || "")) out.push(after.hold ? `Current status: ${STEP_LABEL[after.hold]}` : "Current status cleared");
  return out.join("; ");
}
let demoLog = [], logCache = [];
function normLog(list) {
  return (list || []).filter(r => r && (r.Changes || r.changes)).map(r => ({
    when: String(r.When || r.when || ""), by: r.By || r.by || "", id: r.ID || r.id || "",
    exam: r.Exam || r.exam || "", module: String(r.Module || r.module || ""), subject: r.Subject || r.subject || "",
    chapter: r.Chapter || r.chapter || "", changes: r.Changes || r.changes || "" }))
    .sort((a, b) => b.when.localeCompare(a.when)).slice(0, 2000);
}
const asList = v => typeof v === "string" ? (() => { try { return JSON.parse(v); } catch { return []; } })() : (v || []);

async function getRows(force) {
  if (DEMO) return normalise(demoRows);
  if (MODE === "db") return normalise(await dbRows());
  if (!force && cache && Date.now() - cacheAt < 15000) return cache;
  const out = await callFlow(FLOW_GET_URL, { action: "get" });
  const list = Array.isArray(out) ? out : asList(out && (out.rows || out.value || out.body));
  if (out && !Array.isArray(out) && out.log !== undefined) logCache = normLog(asList(out.log));
  if (out && !Array.isArray(out) && out.settings !== undefined && SETTINGS_IN_EXCEL()) {
    const o = {}; for (const r of asList(out.settings)) { try { if (r.Key) o[r.Key] = JSON.parse(r.Value || "{}"); } catch {} }
    applySettings(o);
  }
  cache = normalise(list); cacheAt = Date.now();
  return cache;
}
let settingsLoaded = false;
const SETTINGS_IN_EXCEL = () => EXCEL && !!FLOW_SETTINGS_URL;
async function loadSettings(force) {
  if (DEMO || SETTINGS_IN_EXCEL()) return;          // Excel: settings arrive with the Get flow
  if (!DATABASE_URL || (settingsLoaded && !force)) return;
  const { rows } = await (await db()).query("SELECT key, data FROM tracker_settings");
  applySettings(Object.fromEntries(rows.map(r => [r.key, r.data]))); settingsLoaded = true;
}
async function storeSetting(key, value) {
  if (SETTINGS_IN_EXCEL()) { await callFlow(FLOW_SETTINGS_URL, { Key: key, Value: JSON.stringify(value) }); cache = null; }
  else if (DATABASE_URL) await (await db()).query("INSERT INTO tracker_settings (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = $2", [key, value]);
  else if (!DEMO) throw Object.assign(new Error("Settings need DATABASE_URL (or FLOW_SETTINGS_URL) set in Render."), { code: 400 });
  SETTINGS[key] = value; effCache = null;
}
async function logEntries(entries) {
  for (const entry of entries) {
    if (DEMO) demoLog.unshift(normLog([entry])[0]);
    else if (MODE === "db") await (await db()).query("INSERT INTO tracker_log (data) VALUES ($1)", [entry]);
    else logCache.unshift(normLog([entry])[0]);   // Excel: shown until the next refresh (settings changes are not written to tblLog)
  }
}
async function getLog() {
  if (DEMO) return demoLog;
  if (MODE === "db") {
    const { rows } = await (await db()).query("SELECT data FROM tracker_log ORDER BY id DESC LIMIT 2000");
    return normLog(rows.map(r => r.data));
  }
  await getRows(Date.now() - cacheAt > 15000);
  return logCache;
}

async function saveRow(p, role) {
  if (!IDS.has(p.ID)) throw new Error("Unknown row");
  if (role === "view") throw Object.assign(new Error("This is a view-only login, so changes can't be saved."), { code: 403 });
  for (const c of (Array.isArray(p.changed) ? p.changed : DATE_COLS))
    if (!canEdit(role, p.ID, c)) throw Object.assign(new Error(`Your login (${roleLabel(role)}) can't change ${c} for this chapter.`), { code: 403 });
  // Start from the latest copy of the row in Excel and apply only what this person changed,
  // so two people working on the same chapter don't overwrite each other.
  const latest = (await getRows(Date.now() - cacheAt > 5000)).find(r => r.ID === p.ID) || {};
  const changed = new Set(Array.isArray(p.changed) ? p.changed : DATE_COLS);
  const body = { ID: p.ID };
  for (const c of DATE_COLS) {
    let v = changed.has(c) ? (p.values && p.values[c] ? String(p.values[c]) : "") : (latest[c] || "");
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error("Bad date for " + c);
    // A step can't be marked done on a day that hasn't happened yet (India time).
    if (v && changed.has(c) && v > nowIST().slice(0, 10))
      throw Object.assign(new Error(`${STEP_LABEL[c] || c}: ${nice(v)} is in the future. Enter the date the step was actually finished.`), { code: 400 });
    body[c] = toSerial(v);
  }
  const hold = p.holdChanged === false ? (latest.hold || "") : (p.hold || "");
  if (p.holdChanged !== false && hold !== (latest.hold || "")) {
    const ok = role === "admin" || ((!hold || canEdit(role, p.ID, hold)) && (!latest.hold || canEdit(role, p.ID, latest.hold)));
    if (!ok) throw Object.assign(new Error(`Your login (${roleLabel(role)}) can't change this chapter's current status.`), { code: 403 });
  }
  if (hold && !DATE_COLS.includes(hold)) throw new Error("Bad current status");
  body["Current status"] = hold;
  body["Updated by"] = role && role.startsWith("member:") ? role.slice(7) : String(p.by || "").slice(0, 60);
  body["Updated at"] = nowIST();
  const after = { hold }; DATE_COLS.forEach(c => (after[c] = toIso(body[c])));
  const changes = describe(latest, after);
  if (!changes) return { ok: true, at: latest.at || body["Updated at"], unchanged: true };
  const m = META[p.ID];
  const entry = { When: body["Updated at"], By: body["Updated by"] || "Unknown", Exam: m.Exam, Module: String(m.Module), Subject: m.Subject, Chapter: m.Chapter, ID: p.ID, Changes: changes };
  if (DEMO) {
    const r = demoRows.find(x => x.ID === p.ID);
    Object.assign(r, body);
    demoLog.unshift(normLog([entry])[0]); demoLog = demoLog.slice(0, 2000);
  } else if (MODE === "db") {
    const d = await db();
    await d.query("UPDATE tracker_rows SET data = $2 WHERE id = $1", [p.ID, body]);
    await d.query("INSERT INTO tracker_log (data) VALUES ($1)", [entry]);
  } else {
    // The Save flow updates the row and adds one line to the Activity log table (tblLog).
    await callFlow(FLOW_SAVE_URL, { ...body, Exam: entry.Exam, Module: entry.Module, Subject: entry.Subject, Chapter: entry.Chapter, Changes: changes });
    cache = null;
  }
  return { ok: true, at: body["Updated at"], changes };
}

const CODE_NAME = () => Object.fromEntries(Object.entries(COL_CODE).map(([c, code]) => [code, STEP_LABEL[c]]));
async function saveOwners(changes, by) {
  if (!Array.isArray(changes) || !changes.length) throw Object.assign(new Error("Nothing to change"), { code: 400 });
  const next = JSON.parse(JSON.stringify(SETTINGS.owners)), lines = [];
  for (const c of changes) {
    const k = c.subject + "|" + c.code, exam = c.exam, name = String(c.owner || "").trim().replace(/\s+/g, " ");
    if (!BASE_OWNERS[k] || BASE_OWNERS[k][exam] === undefined) throw Object.assign(new Error("Unknown step: " + k + " " + exam), { code: 400 });
    if (!name || name.length > 60) throw Object.assign(new Error("Each owner needs a name (up to 60 characters)."), { code: 400 });
    const before = ownerOf(c.subject, c.code, exam);
    if (before === name) continue;
    next[k] = next[k] || {}; next[k][exam] = name; lines.push({ k, exam, before, name });
  }
  if (!lines.length) return { ok: true, changed: 0 };
  await storeSetting("owners", next);
  const when = nowIST(), cn = CODE_NAME();
  await logEntries(lines.map(l => { const [subject, code] = l.k.split("|");
    return { When: when, By: by || "Admin", Exam: l.exam, Module: "", Subject: subject, Chapter: "(owner change)", ID: "", Changes: `Owner of ${cn[code]}: ${l.before || "none"} → ${l.name}` }; }));
  return { ok: true, changed: lines.length };
}
async function saveNotPlanned(changes, by) {
  if (!Array.isArray(changes) || !changes.length) throw Object.assign(new Error("Nothing to change"), { code: 400 });
  const next = { ...SETTINGS.notplanned }, lines = [];
  for (const c of changes) {
    const k = c.subject + "|" + c.code;
    if (!BASE_OWNERS[k] || BASE_OWNERS[k][c.exam] === undefined) throw Object.assign(new Error("Unknown step: " + k), { code: 400 });
    const key = k + "|" + c.exam, was = !!next[key], now = !!c.notPlanned;
    if (was === now) continue;
    if (now) next[key] = true; else delete next[key];
    lines.push({ subject: c.subject, code: c.code, exam: c.exam, now });
  }
  if (!lines.length) return { ok: true, changed: 0 };
  await storeSetting("notplanned", next);
  const when = nowIST(), cn = CODE_NAME();
  await logEntries(lines.map(l => ({ When: when, By: by || "Admin", Exam: l.exam, Module: "", Subject: l.subject, Chapter: "(plan change)", ID: "",
    Changes: `${cn[l.code]} marked ${l.now ? "not planned" : "planned again"}` })));
  return { ok: true, changed: lines.length };
}
async function savePlanDates(changes, by) {
  if (!Array.isArray(changes) || !changes.length) throw Object.assign(new Error("Nothing to change"), { code: 400 });
  const next = JSON.parse(JSON.stringify(SETTINGS.plandates)), lines = [];
  for (const c of changes) {
    const b = c.exam + "|" + c.module;
    if (!BASE_DATES[b] || !BASE_DATES[b][c.code]) throw Object.assign(new Error("Unknown module or step"), { code: 400 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(c.date || ""))) throw Object.assign(new Error("Each planned date must be a date."), { code: 400 });
    const before = planDate(c.exam, c.module, c.code);
    if (before === c.date) continue;
    next[b] = next[b] || {}; next[b][c.code] = c.date; lines.push({ ...c, before });
  }
  if (!lines.length) return { ok: true, changed: 0 };
  await storeSetting("plandates", next);
  const when = nowIST(), cn = CODE_NAME(), byBook = {};
  for (const l of lines) (byBook[l.exam + "|" + l.module] = byBook[l.exam + "|" + l.module] || []).push(`${cn[l.code]}: ${nice(l.before)} → ${nice(l.date)}`);
  await logEntries(Object.entries(byBook).map(([b, ch]) => { const [exam, module] = b.split("|");
    return { When: when, By: by || "Admin", Exam: exam, Module: module, Subject: "All subjects", Chapter: "(planned dates)", ID: "", Changes: "Planned date " + ch.join("; ") }; }));
  return { ok: true, changed: lines.length };
}

// ---------- auth ----------
const sign = v => crypto.createHmac("sha256", SECRET).update(v).digest("hex");
// The sign-in cookie holds the time, the role and a signature, so the role can't be changed in the browser.
function authed(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)rs=([^;]+)/);
  if (!m) return null;
  const [t, role, s] = decodeURIComponent(m[1]).split("~");
  if (!t || !role || s !== sign(t + "~" + role) || Date.now() - Number(t) > 30 * 86400000) return null;
  return role;
}
function cookieFor(req, role) {
  const t = String(Date.now()), secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `rs=${encodeURIComponent(t + "~" + role + "~" + sign(t + "~" + role))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`;
}
const attempts = new Map();   // brake on password guessing: 20 wrong passwords per 10 minutes per address
const ipOf = req => (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
function tooMany(req) { const now = Date.now(); const a = (attempts.get(ipOf(req)) || []).filter(x => now - x < 600000); attempts.set(ipOf(req), a); return a.length >= 20; }
function failed(req) { const a = attempts.get(ipOf(req)) || []; a.push(Date.now()); attempts.set(ipOf(req), a); }

// ---------- http ----------
function send(res, code, obj, headers = {}) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((ok, bad) => {
    let b = ""; req.on("data", d => { b += d; if (b.length > 1e5) req.destroy(); });
    req.on("end", () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { bad(e); } });
  });
}
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/api/login" && req.method === "POST") {
      if (tooMany(req)) return send(res, 429, { error: "Too many tries. Wait 10 minutes and try again." });
      const b = await readBody(req);
      const role = roleFor(String(b.password || ""));
      if (!role) { failed(req); return send(res, 401, { error: "Wrong password" }); }
      return send(res, 200, { ok: true, role }, { "Set-Cookie": cookieFor(req, role) });
    }
    if (url.pathname === "/api/logout" && req.method === "POST") {
      return send(res, 200, { ok: true }, { "Set-Cookie": "rs=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" });
    }
    if (url.pathname.startsWith("/api/")) {
      const role = authed(req);
      if (!role) return send(res, 401, { error: "Sign in" });
      if (url.pathname === "/api/data" && req.method === "GET") {
        const rows = await getRows(url.searchParams.get("fresh") === "1");
        await loadSettings(url.searchParams.get("fresh") === "1");
        return send(res, 200, { demo: DEMO, mode: MODE, role, roleLabel: roleLabel(role), canSync: role === "admin" && EXCEL && !!DATABASE_URL, rows, meta: PLAN.rows, plan: effectivePlan(), owners: role === "admin" ? ownersTable() : undefined,
          notplanned: SETTINGS.notplanned, settingsWritable: DEMO || !!DATABASE_URL || SETTINGS_IN_EXCEL(), signoff: effectiveSignoff(), today: nowIST().slice(0, 10) });
      }
      if (url.pathname === "/api/save" && req.method === "POST") {
        try { return send(res, 200, await saveRow(await readBody(req), role)); }
        catch (e) { if (e.code === 403 || e.code === 400) return send(res, e.code, { error: e.message }); throw e; }
      }
    if (url.pathname === "/api/owners" && req.method === "POST") {
      if (role !== "admin") return send(res, 403, { error: "Only the admin login can change owners." });
      try { const b = await readBody(req); return send(res, 200, await saveOwners(b.changes, b.by)); }
      catch (e) { if (e.code === 400) return send(res, 400, { error: e.message }); throw e; }
    }
    if ((url.pathname === "/api/notplanned" || url.pathname === "/api/plandates") && req.method === "POST") {
      if (role !== "admin") return send(res, 403, { error: "Only the admin login can change the plan." });
      try { const b = await readBody(req);
        return send(res, 200, url.pathname === "/api/notplanned" ? await saveNotPlanned(b.changes, b.by) : await savePlanDates(b.changes, b.by)); }
      catch (e) { if (e.code === 400) return send(res, 400, { error: e.message }); throw e; }
    }
    if (url.pathname === "/api/log" && req.method === "GET") {
      return send(res, 200, { log: await getLog() });
    }
    if (url.pathname === "/api/export.csv" && req.method === "GET") {
      const rows = Object.fromEntries((await getRows(true)).map(r => [r.ID, r]));
      const head = ["Exam", "Module", "Subject", "Chapter", ...DATE_COLS, "ID", "Current status", "Updated by", "Updated at"];
      const q = v => /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
      const lines = [head.join(",")].concat(PLAN.rows.map(m => { const r = rows[m.ID] || {};
        return [m.Exam, m.Module, m.Subject, m.Chapter, ...DATE_COLS.map(c => r[c] || ""), m.ID, r.hold || "", r.by || "", r.at || ""].map(q).join(","); }));
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="ranker-tracker-dates.csv"' });
      return res.end("\ufeff" + lines.join("\r\n"));
    }
    if (url.pathname === "/api/sync-to-excel" && req.method === "POST") {
      // One-time copy of the temporary database into Excel, once the flows are set up.
      if (role !== "admin") return send(res, 403, { error: "Only the admin login can do this." });
      if (!EXCEL || !DATABASE_URL) return send(res, 400, { error: "Needs both the flow addresses and DATABASE_URL set in Render" });
      let n = 0;
      for (const r of await dbRows()) {
        const row = { ...r, "Current status": r["Current status"] || r["On hold at"] || "" }; delete row["On hold at"];
        if (!DATE_COLS.some(c => row[c]) && !row["Current status"]) continue;
        const m = META[row.ID]; if (!m) continue;
        await callFlow(FLOW_SAVE_URL, { ...row, "Updated at": row["Updated at"] || nowIST(), Exam: m.Exam, Module: String(m.Module), Subject: m.Subject, Chapter: m.Chapter,
          Changes: "Copied from the temporary database" + (row["Updated by"] ? ` (last saved by ${row["Updated by"]})` : "") }); n++;
      }
      if (FLOW_SETTINGS_URL) {
        const { rows: st } = await (await db()).query("SELECT key, data FROM tracker_settings");
        for (const r of st) await callFlow(FLOW_SETTINGS_URL, { Key: r.key, Value: JSON.stringify(r.data) });
      }
      cache = null;
      return send(res, 200, { ok: true, copied: n });
    }
      return send(res, 404, { error: "Not found" });
    }
    if (url.pathname === "/healthz") return send(res, 200, { ok: true, demo: DEMO });
    // View-only link for external stakeholders: https://<site>/?key=<VIEW_KEY>
    if (VIEW_KEY && url.searchParams.has("key")) {
      const k = url.searchParams.get("key") || "";
      if (k.length === VIEW_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(VIEW_KEY))) {
        res.writeHead(302, { Location: "/", "Set-Cookie": cookieFor(req, "view"), "Cache-Control": "no-store" }); return res.end();
      }
    }
    let f = url.pathname === "/" ? "/index.html" : url.pathname;
    f = path.join(__dirname, "public", path.normalize(f).replace(/^(\.\.[/\\])+/, ""));
    if (!f.startsWith(path.join(__dirname, "public")) || !fs.existsSync(f)) f = path.join(__dirname, "public", "index.html");
    if (!fs.existsSync(f)) { res.writeHead(500, { "Content-Type": "text/plain" }); return res.end("public/index.html is missing. Upload index.html into the public folder on GitHub."); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(f)] || "application/octet-stream" });
    fs.createReadStream(f).on("error", () => res.end()).pipe(res);
  } catch (e) {
    console.error(e);
    try { send(res, 502, { error: String(e.message || e) }); } catch {}
  }
}).listen(PORT, () => console.log(`Tracker on :${PORT} (storage: ${MODE})`));

// Log unexpected errors instead of stopping the whole site.
process.on("unhandledRejection", e => console.error("Unhandled error:", e));
process.on("uncaughtException", e => console.error("Unexpected error:", e));
