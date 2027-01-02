// Ranker Series Publishing Tracker - small web server for Render.
// It serves the page, checks the team password, and passes reads/saves
// to two Power Automate flows that read/write tblUpdate in the Excel file.
// No packages needed: plain Node 18+.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const inbox = require("./inbox");

const PORT = process.env.PORT || 3000;
const FLOW_GET_URL = process.env.FLOW_GET_URL || "";
const FLOW_SAVE_URL = process.env.FLOW_SAVE_URL || "";
const FLOW_SETTINGS_URL = process.env.FLOW_SETTINGS_URL || "";
const TEAMS_WEBHOOK_URL = process.env.TEAMS_WEBHOOK_URL || "";
const TEAMS_DM_URL = process.env.TEAMS_DM_URL || "";
const TEAMS_INBOX_KEY = process.env.TEAMS_INBOX_KEY || "";   // secret the Teams "read the group chat" workflow sends with each message   // Teams workflow that sends each person a private 1:1 message from the Flow bot   // Teams Workflows webhook: posts the daily task messages into a channel  // third flow: keeps admin settings (owners, not planned, plan dates) in tblSettings in Excel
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
  "O PDF QC": "O4", "O CMS Corrections": "O5", "O PDF QC Final": "OF", "O QR Placement": "OQ", "O Print Ready": "O6",
  "Book ID & QR": "BQ", "Cover Page": "F1", "Full Book QC": "F2", "Ready for Publishing": "F3" };
const DTP_COLS = ["T Final Setting", "O QR Placement", "O Print Ready"];
const CHAPTER_COLS = ["T AI QC", "T SME Review", "T Correction", "T Final Setting", "O AI QC", "O SME Review", "O Correction", "O PDF QC", "O CMS Corrections", "O PDF QC Final", "O QR Placement", "O Print Ready"];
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
  if (role && role.startsWith("member:")) return pe[1] === role.slice(7) || taskAssignees(id, COL_CODE[col]).includes(role.slice(7));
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
  "O AI QC", "O SME Review", "O Correction", "O PDF QC", "O CMS Corrections", "O PDF QC Final", "O QR Placement", "O Print Ready",
  "Book ID & QR", "Cover Page", "Full Book QC", "Ready for Publishing"];
const IDS = new Set(PLAN.rows.map(r => r.ID));

// ---------- admin settings: step owners, steps not planned, planned dates ----------
// Owners are kept per subject and step, with one name for NEET and one for JEE, like the Setup tab in Excel.
// PDF QC was split in two (Jan 2027): "O PDF QC" (O4) is now PDF QC - Academic, and PDF QC - Final (OF) comes after
// CMS Corrections. Final starts with the PDF QC owner and the CMS Corrections planned date unless set otherwise.
for (const r of PLAN.rows) { const p = PLAN.plan[r.ID]; if (p && p.O4 && !p.OF) p.OF = [(p.O5 || p.O4)[0], p.O4[1]]; }
const BASE_OWNERS = {};   // "Physics|T1" -> { NEET: "...", JEE: "..." }
const BASE_DATES = {};    // "NEET|1" -> { T1: "2026-12-11", ... }  (every chapter of a module shares the step's planned date)
for (const r of PLAN.rows) for (const [code, v] of Object.entries(PLAN.plan[r.ID] || {})) {
  const k = r.Subject + "|" + code; BASE_OWNERS[k] = BASE_OWNERS[k] || {}; BASE_OWNERS[k][r.Exam] = v[1];
  const b = r.Exam + "|" + r.Module; BASE_DATES[b] = BASE_DATES[b] || {}; BASE_DATES[b][code] = v[0];
}
const SETTINGS = { owners: {}, ownerov: {}, notplanned: {}, plandates: {}, people: {}, revisions: {} };
// ownerov: owners for one module of a subject ("NEET|1|Physics") or one chapter/book row ("ID:N1P01"), per step: { T1: "Name" }.
// The most specific one wins: chapter, then module, then the subject-wide owner.
const TEAM = ["Anil Nethi", "Gowri Paidipalli", "Irshad", "Likith", "Muralikrishna", "Mythili Abburi", "N Venkateswara Rao", "Neelima Kalisetty",
  "Prakhar Verma", "Ravi", "Sahil Kumar", "Santoshi", "Shaikh Nida Sharieff", "Sri Vishnupriya", "Srinivas Rao K", "Vasudevarao Y V"];
function teamNames() { const s = new Set(TEAM);
  for (const k of Object.keys(BASE_OWNERS)) for (const e of ["NEET", "JEE"]) { const n = ownerOf(...k.split("|"), e); if (n) s.add(n); }
  for (const o of Object.values(SETTINGS.ownerov)) for (const n of Object.values(o)) if (n) s.add(n);
  for (const n of Object.keys(SETTINGS.people)) s.add(n);
  return [...s].sort((a, b) => a.localeCompare(b)); }
function rowOwner(r, code) { const ov = SETTINGS.ownerov, a = ov["ID:" + r.ID], b = ov[r.Exam + "|" + r.Module + "|" + r.Subject];
  if (code === "OF") { const o = SETTINGS.owners[r.Subject + "|OF"];   // PDF QC - Final follows the PDF QC - Academic owner unless set
    return (a && a.OF) || (b && b.OF) || (o && o[r.Exam]) || rowOwner(r, "O4"); }
  return (a && a[code]) || (b && b[code]) || ownerOf(r.Subject, code, r.Exam); }   // people: name -> work email (for Teams)
// Per-task extras: people the task is reassigned to (the owner is kept) and a comment. Key: "<row ID>|<step code>".
let TASKS = {};
const taskAssignees = (id, code) => ((TASKS[id + "|" + code] || {}).assignees || []);
let effCache = null;
let INBOX = {};   // updates read from the Teams group chat, waiting for the admin: key "<message id>#<line>"
function ownerOf(subject, code, exam) { const o = SETTINGS.owners[subject + "|" + code]; return (o && o[exam]) || (BASE_OWNERS[subject + "|" + code] || {})[exam] || ""; }
// Planned dates can be set for a whole module ("NEET|1"), one subject of a module ("NEET|1|Physics")
// or one chapter/book row ("ID:N1P01"). The most specific one wins.
function rowPlanDate(r, code) {
  const pd = SETTINGS.plandates, a = pd["ID:" + r.ID], b = pd[r.Exam + "|" + r.Module + "|" + r.Subject];
  if (code === "OF") { const m = pd[r.Exam + "|" + r.Module];   // PDF QC - Final follows CMS Corrections unless given its own date
    return (a && a.OF) || (b && b.OF) || (m && m.OF) || rowPlanDate(r, "O5"); }
  return (a && a[code]) || (b && b[code]) || planDate(r.Exam, r.Module, code);
}
function planDate(exam, module, code) { const o = SETTINGS.plandates[exam + "|" + module]; return (o && o[code]) || (BASE_DATES[exam + "|" + module] || {})[code] || ""; }
const isNotPlanned = (subject, code, exam) => !!SETTINGS.notplanned[subject + "|" + code + "|" + exam] || (code === "OF" && !!SETTINGS.notplanned[subject + "|O4|" + exam]);
function effectivePlan() {
  if (effCache) return effCache;
  const out = {};
  for (const r of PLAN.rows) { out[r.ID] = {};
    for (const code of Object.keys(PLAN.plan[r.ID] || {})) {
      const e = [rowPlanDate(r, code), rowOwner(r, code)];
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
function applySettings(obj) { for (const k of Object.keys(SETTINGS)) if (obj && obj[k] && typeof obj[k] === "object") SETTINGS[k] = (k === "plandates" || k === "ownerov") ? obj[k] : expandAllSubjects(k, obj[k]); effCache = null; }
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
  await pool.query("CREATE TABLE IF NOT EXISTS tracker_tasks (key TEXT PRIMARY KEY, data JSONB NOT NULL)");
  await pool.query("CREATE TABLE IF NOT EXISTS tracker_inbox (key TEXT PRIMARY KEY, data JSONB NOT NULL)");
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
  "O AI QC": "Objective · AI QC", "O SME Review": "Objective · SME Review", "O Correction": "Objective · Correction", "O PDF QC": "Objective · PDF QC - Academic", "O PDF QC Final": "Objective · PDF QC - Final",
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
    const o = {}, t = {}, ib = {};
    for (const r of asList(out.settings)) { try { if (!r.Key) continue; const v = JSON.parse(r.Value || "{}");
      if (String(r.Key).startsWith("task:")) t[String(r.Key).slice(5)] = v; else if (String(r.Key).startsWith("inbox:")) ib[String(r.Key).slice(6)] = v; else o[r.Key] = v; } catch {} }
    applySettings(o); TASKS = t; INBOX = ib;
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
  applySettings(Object.fromEntries(rows.map(r => [r.key, r.data])));
  const { rows: tr } = await (await db()).query("SELECT key, data FROM tracker_tasks");
  TASKS = Object.fromEntries(tr.map(r => [r.key, r.data]));
  const { rows: ir } = await (await db()).query("SELECT key, data FROM tracker_inbox");
  INBOX = Object.fromEntries(ir.map(r => [r.key, r.data])); settingsLoaded = true;
}
async function storeTask(key, value) {
  if (SETTINGS_IN_EXCEL()) { await callFlow(FLOW_SETTINGS_URL, { Key: "task:" + key, Value: JSON.stringify(value) }); cache = null; }
  else if (DATABASE_URL) await (await db()).query("INSERT INTO tracker_tasks (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = $2", [key, value]);
  else if (!DEMO) throw Object.assign(new Error("Saving needs DATABASE_URL (or FLOW_SETTINGS_URL) set in Render."), { code: 400 });
  TASKS[key] = value;
}
// Reassign a task (admin) and/or change its comment (anyone who may edit that step).
async function saveTask(p, role, by) {
  const [id, code] = String(p.key || "").split("|");
  const col = Object.keys(COL_CODE).find(c => COL_CODE[c] === code);
  if (!IDS.has(id) || !col || !(PLAN.plan[id] || {})[code]) throw Object.assign(new Error("Unknown task"), { code: 400 });
  const cur = TASKS[p.key] || {}, next = { ...cur }, lines = [], m = META[id], owner = (effectivePlan()[id][code] || [])[1];
  if (p.assignees !== undefined) {
    if (role !== "admin") throw Object.assign(new Error("Only the admin login can reassign tasks."), { code: 403 });
    const list = [...new Set((Array.isArray(p.assignees) ? p.assignees : []).map(x => String(x).trim().replace(/\s+/g, " ")).filter(x => x && x !== owner && x.length <= 60))];
    const before = cur.assignees || [];
    if (list.join("|") !== before.join("|")) { next.assignees = list;
      lines.push(list.length ? `${STEP_LABEL[col]} reassigned to ${list.join(", ")} (owner ${owner} kept)` : `${STEP_LABEL[col]}: reassignment removed (owner ${owner})`); }
  }
  if (p.doneBy !== undefined) {
    const isAssignee = role && role.startsWith("member:") && (cur.assignees || []).includes(role.slice(7));
    if (!(role === "admin" || canEdit(role, id, col) || isAssignee)) throw Object.assign(new Error("Your login can't change who did this step."), { code: 403 });
    const d = String(p.doneBy || "").trim().replace(/\s+/g, " ").slice(0, 60), val = d === owner ? "" : d;
    if (val !== (cur.doneBy || "")) { next.doneBy = val; lines.push(val ? `${STEP_LABEL[col]} done by ${val} (owner ${owner})` : `${STEP_LABEL[col]}: done by the owner (${owner})`); }
  }
  if (p.comment !== undefined) {
    const isAssignee = role && role.startsWith("member:") && (cur.assignees || []).includes(role.slice(7));
    if (!(role === "admin" || canEdit(role, id, col) || isAssignee)) throw Object.assign(new Error("Your login can't comment on this task."), { code: 403 });
    const c = String(p.comment).slice(0, 500).trim();
    if (c !== (cur.comment || "")) { next.comment = c; lines.push(`${STEP_LABEL[col]} comment: ${c || "(cleared)"}`); }
  }
  if (!lines.length) return { ok: true, task: cur };
  next.at = nowIST(); next.by = by || roleLabel(role);
  await storeTask(p.key, next);
  await logEntries(lines.map(l => ({ When: next.at, By: next.by, Exam: m.Exam, Module: String(m.Module), Subject: m.Subject, Chapter: m.Chapter, ID: id, Changes: l })));
  return { ok: true, task: next };
}
// ---------- Inbox: "Done: ..." lines from the Teams group chat, saved only after the admin approves ----------
async function storeInbox(key, value) {
  if (SETTINGS_IN_EXCEL()) { await callFlow(FLOW_SETTINGS_URL, { Key: "inbox:" + key, Value: JSON.stringify(value) }); cache = null; }
  else if (DATABASE_URL) await (await db()).query("INSERT INTO tracker_inbox (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = $2", [key, value]);
  else if (!DEMO) throw Object.assign(new Error("Saving needs DATABASE_URL (or FLOW_SETTINGS_URL) set in Render."), { code: 400 });
  INBOX[key] = value;
}
function senderName(name, email) {
  const e = String(email || "").toLowerCase().trim();
  if (e) { const hit = Object.entries(SETTINGS.people).find(([, v]) => String(v).toLowerCase() === e); if (hit) return hit[0]; }
  const n = String(name || "").trim(), team = teamNames(), low = n.toLowerCase();
  const exact = team.find(t => t.toLowerCase() === low); if (exact) return exact;
  const nw = low.split(/\s+/).filter(w => w.length > 2);
  const best = team.map(t => ({ t, hit: t.toLowerCase().split(/\s+/).filter(w => w.length > 2 && nw.includes(w)).length })).sort((a, b) => b.hit - a.hit)[0];
  return best && best.hit ? best.t : n || e || "Someone";
}
const stepTitle = code => STEP_LABEL[Object.keys(COL_CODE).find(c => COL_CODE[c] === code)] || code;
function itemLabel(id, code) { const r = META[id]; return `${r.Exam} M${r.Module} ${r.Subject} · ${r.Book ? "Book" : r.Chapter} · ${stepTitle(code)}`; }
// Teams triggers put the message in different places; find the text, sender, id and time wherever they are.
function normTeams(b) {
  const found = { html: "", from: "", email: "", id: "", time: "", bot: false };
  const seen = new Set();
  const walk = (o, keyPath) => {
    if (!o || typeof o !== "object" || seen.has(o)) return; seen.add(o);
    for (const [k, v] of Object.entries(o)) {
      const kl = k.toLowerCase(), path = keyPath + "/" + kl;
      if (typeof v === "string") {
        if (!found.html && (kl === "content" || kl === "messagebodycontent" || kl === "bodycontent" || kl === "html" || kl === "text" || (kl === "body" && /done/i.test(v)) || (kl === "message" && /done/i.test(v)))) found.html = v;
        else if (/done\s*[:\-–]/i.test(v) && !found.html) found.html = v;
        if (!found.from && (kl === "displayname" || kl === "from" || kl === "fromdisplayname" || kl === "sender")) found.from = v;
        if (!found.email && (kl === "userprincipalname" || kl === "email" || kl === "mail") && v.includes("@")) found.email = v;
        if (!found.id && (kl === "messageid" || (kl === "id" && /^\d{10,}$/.test(v)))) found.id = v;
        if (!found.time && (kl === "createddatetime" || kl === "time" || kl === "createdat") && !isNaN(Date.parse(v))) found.time = v;
      } else if (v && typeof v === "object") { if (kl === "application" && Object.keys(v).length) found.bot = true; walk(v, path); }
    }
  };
  walk(b, "");
  return { messageId: b.messageId || found.id || b.id, from: (typeof b.from === "string" && b.from) || found.from, email: b.email || found.email,
    time: (typeof b.time === "string" && b.time) || found.time, html: (typeof b.html === "string" && b.html) || found.html, bot: found.bot || !!b.bot };
}
async function receiveTeams(raw) {
  const b = normTeams(raw || {});
  const msgId = String(b.messageId || b.id || "").slice(0, 120) || crypto.randomBytes(6).toString("hex");
  if (Object.keys(INBOX).some(k => k.startsWith(msgId + "#"))) return { ok: true, duplicate: true, reply: "" };
  const msgRaw = String(b.html || b.text || b.body || "");
  // Never read the tracker's own replies (or any bot's message) as updates
  if (b.bot || /Sent to the tracker for approval|the tracker couldn['’]t read|can['’]t be recorded yet|still pending|Please post it again|Example:/i.test(inbox.htmlToText(msgRaw))) return { ok: true, items: 0, reply: "", note: "the tracker's own message: ignored" };
  const lines = inbox.doneLines(msgRaw);
  if (!lines.length) return { ok: true, items: 0, reply: "", gotText: !!b.html, gotSender: b.from || "", note: b.html ? "no Done: line in this message" : "no message text found in what the flow sent" };   // ordinary chat: ignored
  const t = b.time ? new Date(b.time) : new Date();
  const msgDate = new Date((isNaN(t) ? Date.now() : t.getTime()) + 5.5 * 3600000).toISOString().slice(0, 10), today = nowIST().slice(0, 10);
  const from = senderName(b.from, b.email), at = nowIST(), plan = effectivePlan(), out = [];
  let n = 0;
  // Steps must be finished in order within each part; Book ID & QR is an early, separate step
  const ORDER = { T: ["T1", "T2", "T3", "T4"], O: ["O1", "O2", "O3", "O4", "O5", "OF", "OQ", "O6"], F: ["F1", "F2", "F3"] };
  const rowsNow = Object.fromEntries((await getRows()).map(x => [x.ID, x]));
  const colOf = code => Object.keys(COL_CODE).find(c => COL_CODE[c] === code);
  const thisMsg = new Set();   // steps reported earlier in this same message count as done
  const pendingEarlier = (id, code) => {
    const seq = ORDER[code[0]]; if (!seq || !seq.includes(code)) return [];
    return seq.slice(0, seq.indexOf(code)).filter(c => (PLAN.plan[id] || {})[c] && (plan[id][c] || [])[2] !== "np"
      && !(rowsNow[id] || {})[colOf(c)] && !thisMsg.has(id + "|" + c)
      && !Object.values(INBOX).some(v => v.status === "pending" && v.ID === id && v.code === c));
  };
  let held = 0;
  for (const [i, line] of lines.slice(0, 30).entries()) {
    const r = inbox.parseLine(line, msgDate, PLAN.rows, (id, code) => !!(PLAN.plan[id] || {})[code] && (plan[id][code] || [])[2] !== "np");
    const ids = r.many || (r.ID ? [r.ID] : []);
    if (r.date && r.date > today) { r.error = `${nice(r.date)} is in the future`; ids.length = 0; }
    if (!ids.length) { await storeInbox(`${msgId}#${i}`, { at, from, email: b.email || "", line, msgDate, status: "unmatched", error: r.error || "couldn't read this" }); out.push(`✗ "${line}": ${r.error || "couldn't read this"}`); continue; }
    const blocked = ids.map(id => [id, pendingEarlier(id, r.code)]).filter(([, p]) => p.length);
    if (blocked.length) {
      const part = r.code[0] === "T" ? "Theory" : r.code[0] === "O" ? "Objective" : "Book";
      const sn = c => String(CODE_NAME()[c] || c).replace(/^(Theory|Objective|Final book|Book)\s*·\s*/i, "");
      const msg = blocked.length === 1 && ids.length === 1
        ? `earlier ${part} steps are still pending: ${blocked[0][1].map(sn).join(", ")}. Post those first (one per line), then this one.`
        : `earlier ${part} steps are still pending for ${blocked.map(([id, p]) => `${META[id].Chapter} (${p.map(sn).join(", ")})`).join("; ")}.`;
      await storeInbox(`${msgId}#${i}`, { at, from, email: b.email || "", line, msgDate, status: "unmatched", error: msg });
      out.push(`✗ ${itemLabel(ids[0], r.code)}${ids.length > 1 ? ` (+${ids.length - 1} more)` : ""}: ${msg}`); held++; continue;
    }
    for (const [j, id] of ids.entries()) {
      thisMsg.add(id + "|" + r.code);
      const col = Object.keys(COL_CODE).find(c => COL_CODE[c] === r.code), cur = ((await getRows()).find(x => x.ID === id) || {})[col] || "";
      await storeInbox(`${msgId}#${i}${ids.length > 1 ? "." + j : ""}`, { at, from, email: b.email || "", line, msgDate, status: "pending", ID: id, code: r.code, date: r.date, current: cur, owner: (plan[id][r.code] || [])[1] || "", note: r.note || "" });
      n++;
    }
    out.push(`✓ ${ids.length > 1 ? ids.length + " chapters: " + ids.map(id => META[id].Chapter).join(", ") + " · " + stepTitle(r.code) : itemLabel(ids[0], r.code)} (${nice(r.date)})${r.note ? " – note: " + r.note : ""}`);
  }
  const bad = out.some(l => l.startsWith("✗") && !l.includes("still pending"));
  const head = n ? `Thanks ${from.split(" ")[0]}. Sent to the tracker for approval:` : held && held === out.length ? `${from.split(" ")[0]}, this update can't be recorded yet:` : `${from.split(" ")[0]}, the tracker couldn't read this update:`;
  return { ok: true, items: n, reply: head + "\n" + out.join("\n") + (bad ? "\nPlease post it again in full. Example: NEET · Physics · G12 · M-6 · Nuclei · Objective · SME Review · Done" : "") };
}
function inboxList() { return Object.entries(INBOX).map(([key, v]) => ({ key, ...v, label: v.ID ? itemLabel(v.ID, v.code) : "" })).sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.key.localeCompare(b.key)); }
async function actInbox(b, by) {
  const keys = Array.isArray(b.keys) ? b.keys.filter(k => INBOX[k]) : [];
  if (!keys.length) throw Object.assign(new Error("Nothing selected"), { code: 400 });
  const res = { approved: 0, rejected: 0, errors: [] }, when = nowIST();
  for (const k of keys) {
    const e = INBOX[k];
    if (b.action === "reject") { if (e.status !== "approved") { await storeInbox(k, { ...e, status: "rejected", doneAt: when, doneBy: by }); res.rejected++; } continue; }
    if (b.action !== "approve" || e.status !== "pending") continue;
    const date = (b.dates && b.dates[k]) || e.date, col = Object.keys(COL_CODE).find(c => COL_CODE[c] === e.code);
    try {
      await saveRow({ ID: e.ID, values: { [col]: date }, changed: [col], holdChanged: false, by: `${e.from} via Teams (approved by ${by})` }, "admin");
      const owner = (effectivePlan()[e.ID][e.code] || [])[1];
      if (e.from && e.from !== owner && teamNames().includes(e.from)) await saveTask({ key: e.ID + "|" + e.code, doneBy: e.from }, "admin", `${by} (from Teams)`);
      await storeInbox(k, { ...e, date, status: "approved", doneAt: when, doneBy: by }); res.approved++;
    } catch (err) { res.errors.push(`${itemLabel(e.ID, e.code)}: ${err.message}`); }
  }
  return { ok: true, ...res };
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
  if (changes.some(c => c.scope)) return saveOwnerScopes(changes, by);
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
// Module / chapter owners: [{ scope: "NEET|1|Physics" | "ID:N1P01", code, owner }]; owner "" removes that level's own owner.
async function saveOwnerScopes(changes, by) {
  const next = JSON.parse(JSON.stringify(SETTINGS.ownerov)), lines = [], cn = CODE_NAME();
  for (const c of changes) {
    const scope = String(c.scope || ""), code = String(c.code || ""), name = String(c.owner || "").trim().replace(/\s+/g, " ");
    let rows, exam, module, subject, chapter = "";
    if (scope.startsWith("ID:")) { const r = META[scope.slice(3)]; if (!r) throw Object.assign(new Error("Unknown chapter"), { code: 400 }); rows = [r]; exam = r.Exam; module = r.Module; subject = r.Subject; chapter = r.Chapter; }
    else { [exam, module, subject] = scope.split("|"); rows = PLAN.rows.filter(r => r.Exam === exam && String(r.Module) === module && r.Subject === subject); }
    if (!rows.length || !rows.some(r => (PLAN.plan[r.ID] || {})[code])) throw Object.assign(new Error("Unknown step for " + scope), { code: 400 });
    if (name.length > 60) throw Object.assign(new Error("Names can be up to 60 characters."), { code: 400 });
    const own = (next[scope] || {})[code] || "";
    if (own === name) continue;
    const before = scope.startsWith("ID:") ? rowOwner(rows[0], code) : (own || ownerOf(subject, code, exam));
    if (name) { next[scope] = next[scope] || {}; next[scope][code] = name; } else if (next[scope]) { delete next[scope][code]; if (!Object.keys(next[scope]).length) delete next[scope]; }
    lines.push({ exam, module, subject, chapter: chapter || "(owner change)", id: scope.startsWith("ID:") ? scope.slice(3) : "",
      text: `Owner of ${cn[code]}${chapter ? "" : ` for Module ${module}`}: ${before || "none"} → ${name || "back to the " + (scope.startsWith("ID:") ? "module's" : "subject's") + " owner"}` });
  }
  if (!lines.length) return { ok: true, changed: 0 };
  await storeSetting("ownerov", next);
  const when = nowIST();
  await logEntries(lines.map(l => ({ When: when, By: by || "Admin", Exam: l.exam, Module: String(l.module), Subject: l.subject, Chapter: l.chapter, ID: l.id, Changes: l.text })));
  return { ok: true, changed: lines.length };
}
async function savePeople(people, by) {
  if (!people || typeof people !== "object") throw Object.assign(new Error("Nothing to save"), { code: 400 });
  const next = {}, ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  for (const [n, e] of Object.entries(people)) {
    const name = String(n).trim(), email = String(e || "").trim().toLowerCase();
    if (!name) continue; if (email && !ok.test(email)) throw Object.assign(new Error(`"${email}" isn't an email address (${name}).`), { code: 400 });
    if (email) next[name] = email;
  }
  await storeSetting("people", next);
  await logEntries([{ When: nowIST(), By: by || "Admin", Exam: "", Module: "", Subject: "", Chapter: "(people)", ID: "", Changes: `Team emails updated (${Object.keys(next).length} people)` }]);
  return { ok: true, count: Object.keys(next).length };
}
function taskCard(it, siteUrl, who) {
  const lines = (it.lines || []).map(String).slice(0, 25);
  const body = [
    { type: "TextBlock", size: "Medium", weight: "Bolder", wrap: true, text: `Ranker Series tasks for ${who}` },
    { type: "TextBlock", isSubtle: true, spacing: "None", wrap: true, text: `${it.count} pending as of ${String(it.date || "").slice(0, 20)}` },
    ...lines.map(l => ({ type: "TextBlock", wrap: true, spacing: "Small", text: "• " + l })),
  ];
  if ((it.count || 0) > lines.length) body.push({ type: "TextBlock", isSubtle: true, wrap: true, text: `…and ${it.count - lines.length} more on the tracker.` });
  return { type: "AdaptiveCard", $schema: "http://adaptivecards.io/schemas/adaptive-card.json", version: "1.4", body,
    actions: [{ type: "Action.OpenUrl", title: "Open the tracker", url: siteUrl }], msteams: { width: "Full" } };
}
// Private messages: one request per person to the TEAMS_DM_URL workflow; the workflow posts the card to that person's chat with the Flow bot.
async function sendTeamsDM(items, siteUrl, by) {
  if (!TEAMS_DM_URL) throw Object.assign(new Error("Private Teams messages aren't set up yet: add TEAMS_DM_URL in Render."), { code: 400 });
  if (!Array.isArray(items) || !items.length) throw Object.assign(new Error("No messages to send"), { code: 400 });
  const results = [];
  for (const it of items.slice(0, 60)) {
    const name = String(it.name || "").slice(0, 60), email = SETTINGS.people[name] || "";
    if (!email) { results.push({ name, ok: false, error: "no email" }); continue; }
    const card = taskCard(it, siteUrl, name);
    try {
      const r = await fetch(TEAMS_DM_URL, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, name, card: JSON.stringify(card),
          type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }] }) });
      results.push({ name, ok: r.ok, status: r.status });
    } catch (e) { results.push({ name, ok: false, error: e.message }); }
  }
  const sent = results.filter(r => r.ok).length, noMail = results.filter(r => r.error === "no email").map(r => r.name);
  await logEntries([{ When: nowIST(), By: by || "Admin", Exam: "", Module: "", Subject: "", Chapter: "(Teams)", ID: "", Changes: `Private task messages sent in Teams to ${sent} of ${results.length} people${noMail.length ? "; no email for " + noMail.join(", ") : ""}` }]);
  return { ok: true, sent, results, noMail };
}
// One Adaptive Card per person, posted to the Teams channel through the Workflows webhook, with an @mention when the email is known.
async function sendTeams(items, siteUrl, by) {
  if (!TEAMS_WEBHOOK_URL) throw Object.assign(new Error("Teams isn't set up yet: add TEAMS_WEBHOOK_URL in Render."), { code: 400 });
  if (!Array.isArray(items) || !items.length) throw Object.assign(new Error("No messages to send"), { code: 400 });
  const results = [];
  for (const it of items.slice(0, 60)) {
    const name = String(it.name || "").slice(0, 60), email = SETTINGS.people[name] || "", lines = (it.lines || []).map(String).slice(0, 25);
    const who = email ? `<at>${name}</at>` : name;
    const body = [
      { type: "TextBlock", size: "Medium", weight: "Bolder", wrap: true, text: `Ranker Series tasks for ${who}` },
      { type: "TextBlock", isSubtle: true, spacing: "None", wrap: true, text: `${it.count} pending as of ${String(it.date || "").slice(0, 20)}` },
      ...lines.map(l => ({ type: "TextBlock", wrap: true, spacing: "Small", text: "• " + l })),
    ];
    if ((it.count || 0) > lines.length) body.push({ type: "TextBlock", isSubtle: true, wrap: true, text: `…and ${it.count - lines.length} more on the tracker.` });
    const card = { type: "AdaptiveCard", $schema: "http://adaptivecards.io/schemas/adaptive-card.json", version: "1.4", body,
      actions: [{ type: "Action.OpenUrl", title: "Open the tracker", url: siteUrl }],
      msteams: email ? { width: "Full", entities: [{ type: "mention", text: `<at>${name}</at>`, mentioned: { id: email, name } }] } : { width: "Full" } };
    try {
      const r = await fetch(TEAMS_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }] }) });
      results.push({ name, ok: r.ok, status: r.status, mentioned: !!email });
    } catch (e) { results.push({ name, ok: false, error: e.message }); }
  }
  const sent = results.filter(r => r.ok).length;
  await logEntries([{ When: nowIST(), By: by || "Admin", Exam: "", Module: "", Subject: "", Chapter: "(Teams)", ID: "", Changes: `Task messages posted to Teams for ${sent} of ${results.length} people` }]);
  return { ok: true, sent, results };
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
const SCOPE_RE = [/^(NEET|JEE)\|[1-6]$/, /^(NEET|JEE)\|[1-6]\|(Physics|Chemistry|Biology|Mathematics)$/, /^ID:([A-Z0-9]+)$/];
function scopeLabel(sc) {
  if (sc.startsWith("ID:")) { const m = META[sc.slice(3)]; return m ? `${m.Exam} M${m.Module} ${m.Subject} · ${m.Chapter}` : sc; }
  const [e, mo, sb] = sc.split("|"); return `${e} Module ${mo}${sb ? " " + sb : ""}`;
}
function scopeValue(sc, code) {   // the date a scope currently resolves to (before this change)
  if (sc.startsWith("ID:")) return rowPlanDate(META[sc.slice(3)], code);
  const [e, mo, sb] = sc.split("|");
  if (sb) { const o = SETTINGS.plandates[sc]; return (o && o[code]) || planDate(e, +mo, code); }
  return planDate(e, +mo, code);
}
// changes: [{scope, code, date}] — date "" removes that level's own date (the level above applies again)
async function savePlanDates(changes, by) {
  if (!Array.isArray(changes) || !changes.length) throw Object.assign(new Error("Nothing to change"), { code: 400 });
  const next = JSON.parse(JSON.stringify(SETTINGS.plandates)), lines = [];
  for (const c0 of changes) {
    const c = { ...c0, scope: c0.scope || (c0.exam + "|" + c0.module) };
    if (!SCOPE_RE.some(r => r.test(c.scope))) throw Object.assign(new Error("Unknown plan level: " + c.scope), { code: 400 });
    if (c.scope.startsWith("ID:") && !IDS.has(c.scope.slice(3))) throw Object.assign(new Error("Unknown chapter"), { code: 400 });
    if (!Object.values(COL_CODE).includes(c.code)) throw Object.assign(new Error("Unknown step"), { code: 400 });
    if (c.code === "F3") throw Object.assign(new Error("The final CRC dates are fixed and can't be changed. Only the internal step dates can be revised."), { code: 400 });
    const date = String(c.date || "");
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Object.assign(new Error("Each planned date must be a date."), { code: 400 });
    if (SCOPE_RE[0].test(c.scope) && !date) throw Object.assign(new Error("A module's planned date can't be empty."), { code: 400 });
    const before = scopeValue(c.scope, c.code), had = !!(next[c.scope] && next[c.scope][c.code]);
    if (date) { if (had && next[c.scope][c.code] === date) continue; next[c.scope] = next[c.scope] || {}; next[c.scope][c.code] = date; }
    else { if (!had) continue; delete next[c.scope][c.code]; if (!Object.keys(next[c.scope]).length) delete next[c.scope]; }
    lines.push({ ...c, date, before });
  }
  if (!lines.length) return { ok: true, changed: 0 };
  await storeSetting("plandates", next);
  const when = nowIST(), cn = CODE_NAME(), by_ = {};
  for (const l of lines) (by_[l.scope] = by_[l.scope] || []).push(l.date ? `${cn[l.code]}: ${nice(l.before)} → ${nice(l.date)}` : `${cn[l.code]}: own date removed`);
  await logEntries(Object.entries(by_).map(([sc, ch]) => { const m = sc.startsWith("ID:") ? META[sc.slice(3)] : null, [e, mo, sb] = sc.split("|");
    return { When: when, By: by || "Admin", Exam: m ? m.Exam : e, Module: String(m ? m.Module : mo), Subject: m ? m.Subject : (sb || "All subjects"),
      Chapter: m ? m.Chapter : "(planned dates)", ID: m ? m.ID : "", Changes: "Planned date " + ch.join("; ") }; }));
  return { ok: true, changed: lines.length };
}

// ---------- one-time plan revisions (applied once, then remembered in settings) ----------
const OBJ_AFTER_AIQC = ["O2", "O3", "O4", "O5", "OQ", "O6"], OBJ_ALL = ["O1", ...OBJ_AFTER_AIQC];
const REVISIONS = [{
  id: "2026-12-23 objective targets",
  // Chemistry: revised Objective target per module (subject level)
  subject: { "NEET|1|Chemistry": "2026-12-23", "NEET|2|Chemistry": "2026-12-25", "NEET|3|Chemistry": "2026-12-28", "NEET|4|Chemistry": "2026-12-29",
             "NEET|5|Chemistry": "2026-12-30", "NEET|6|Chemistry": "2026-12-31",
             "JEE|1|Chemistry": "2026-12-24", "JEE|2|Chemistry": "2026-12-26", "JEE|3|Chemistry": "2026-12-28", "JEE|4|Chemistry": "2026-12-29",
             "JEE|5|Chemistry": "2026-12-30", "JEE|6|Chemistry": "2026-12-31" },
  // NEET Physics: Objective AI QC already done; revised Objective target per chapter (first 3 chapters unchanged)
  chapter: { N2P04: "2026-12-23", N3P06: "2026-12-23", N3P05: "2026-12-24", N4P08: "2026-12-24", N6P13: "2026-12-25", N6P12: "2026-12-27",
             N4P07: "2026-12-28", N5P09: "2026-12-29", N5P10: "2026-12-30", N6P11: "2026-12-31", N6P14: "2026-12-31" },
  aiqcDoneOn: "2026-12-22", by: "Likith (revised Objective targets)",
}, {
  id: "2026-12-23 team emails", by: "Likith (team emails)",
  // Work emails for Teams; added only for names that don't have one yet
  people: { "Sri Vishnupriya": "vishnupriya.vangaru@infinitylearn.com", "Prakhar Verma": "prakhar.verma@infinitylearn.com",
    "Irshad": "irshad.alam@infinitylearn.com", "Neelima Kalisetty": "neelima.kalisetty@infinitylearn.com", "Vasudevarao Y V": "vasudevarao.yv@infinitylearn.com",
    "Srinivas Rao K": "srinivasrao.kalpagur@infinitylearn.com", "Muralikrishna": "muralikrishna@infinitylearn.com", "Likith": "likith.l@infinitylearn.com",
    "Mythili Abburi": "mythili.abburi@infinitylearn.com", "N Venkateswara Rao": "venkateswararao.n@infinitylearn.com", "Sahil Kumar": "sahil.kumar@infinitylearn.com",
    "Shaikh Nida Sharieff": "shaikhnida.sharieff@infinitylearn.com", "Gowri Paidipalli": "gowri.paidipalli@infinitylearn.com", "Santoshi": "santoshi.t@infinitylearn.com",
    "Anil Nethi": "anilkumar.nethi@infinitylearn.com", "Ravi": "ravi.t@infinitylearn.com" },
}];
let revisionsChecked = false;
async function applyRevisions() {
  if (revisionsChecked) return; revisionsChecked = true;
  for (const rv of REVISIONS) {
    if ((SETTINGS.revisions || {})[rv.id]) continue;
    try {
      if (rv.people) {
        const next = { ...SETTINGS.people }; let added = 0;
        for (const [n, e] of Object.entries(rv.people)) if (!next[n]) { next[n] = e; added++; }
        await storeSetting("people", next);
        await logEntries([{ When: nowIST(), By: rv.by, Exam: "", Module: "", Subject: "", Chapter: "(people)", ID: "", Changes: `Team emails added for ${added} people` }]);
        await storeSetting("revisions", { ...(SETTINGS.revisions || {}), [rv.id]: nowIST() });
        continue;
      }
      const next = JSON.parse(JSON.stringify(SETTINGS.plandates));
      for (const [sc, d] of Object.entries(rv.subject)) { next[sc] = next[sc] || {}; for (const c of OBJ_ALL) next[sc][c] = d; }
      for (const [id, d] of Object.entries(rv.chapter)) { const sc = "ID:" + id; next[sc] = next[sc] || {}; for (const c of OBJ_AFTER_AIQC) next[sc][c] = d; }
      await storeSetting("plandates", next);
      const rows = Object.fromEntries((await getRows(true)).map(r => [r.ID, r]));
      let marked = 0;
      for (const id of Object.keys(rv.chapter)) {
        if (rows[id] && rows[id]["O AI QC"]) continue;
        await saveRow({ ID: id, values: { "O AI QC": rv.aiqcDoneOn }, changed: ["O AI QC"], holdChanged: false, by: rv.by }, "admin"); marked++;
      }
      await logEntries([{ When: nowIST(), By: rv.by, Exam: "", Module: "", Subject: "", Chapter: "(planned dates)", ID: "",
        Changes: `Revised Objective targets: Chemistry for 12 modules; NEET Physics for ${Object.keys(rv.chapter).length} chapters (Objective AI QC marked done for ${marked})` }]);
      await storeSetting("revisions", { ...(SETTINGS.revisions || {}), [rv.id]: nowIST() });
    } catch (e) { console.error("Revision not applied:", rv.id, e.message); revisionsChecked = false; }
  }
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
    if (url.pathname === "/api/teams-in" && req.method === "POST") {   // called by the Teams workflow, not by a browser
      const k = url.searchParams.get("key") || req.headers["x-tracker-key"] || "";
      if (!TEAMS_INBOX_KEY || k.length !== TEAMS_INBOX_KEY.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(TEAMS_INBOX_KEY)))
        return send(res, 403, { error: "Wrong or missing key" });
      try { await getRows(); await loadSettings(); return send(res, 200, await receiveTeams(await readBody(req))); }
      catch (e) { return send(res, e.code || 500, { error: e.message, reply: "The tracker couldn't read this message: " + e.message }); }
    }
    if (url.pathname.startsWith("/api/")) {
      const role = authed(req);
      if (!role) return send(res, 401, { error: "Sign in" });
      if (url.pathname === "/api/data" && req.method === "GET") {
        let rows = await getRows(url.searchParams.get("fresh") === "1");
        await loadSettings(url.searchParams.get("fresh") === "1");
        if (!revisionsChecked) { await applyRevisions(); rows = await getRows(true); }
        return send(res, 200, { demo: DEMO, mode: MODE, role, roleLabel: roleLabel(role), canSync: role === "admin" && EXCEL && !!DATABASE_URL, rows, meta: PLAN.rows, plan: effectivePlan(), owners: role === "admin" ? ownersTable() : undefined, ownerov: role === "admin" ? SETTINGS.ownerov : undefined, team: role && role !== "view" ? teamNames() : undefined,
          notplanned: SETTINGS.notplanned, tasks: TASKS, plandates: role === "admin" ? SETTINGS.plandates : undefined, baseDates: role === "admin" ? BASE_DATES : undefined, teamsReady: !!TEAMS_WEBHOOK_URL, teamsDmReady: !!TEAMS_DM_URL, inboxReady: !!TEAMS_INBOX_KEY, inboxPending: role === "admin" ? Object.values(INBOX).filter(v => v.status === "pending" || v.status === "unmatched").length : undefined,
          people: role === "admin" ? SETTINGS.people : undefined, settingsWritable: DEMO || !!DATABASE_URL || SETTINGS_IN_EXCEL(), signoff: effectiveSignoff(), today: nowIST().slice(0, 10) });
      }
      if (url.pathname === "/api/save" && req.method === "POST") {
        try { return send(res, 200, await saveRow(await readBody(req), role)); }
        catch (e) { if (e.code === 403 || e.code === 400) return send(res, e.code, { error: e.message }); throw e; }
      }
    if ((url.pathname === "/api/people" || url.pathname === "/api/teams" || url.pathname === "/api/teamsdm") && req.method === "POST") {
      if (role !== "admin") return send(res, 403, { error: "Only the admin login can do this." });
      try { const b = await readBody(req);
        if (url.pathname === "/api/people") return send(res, 200, await savePeople(b.people, b.by));
        const site = (req.headers["x-forwarded-proto"] || "http") + "://" + req.headers.host;
        if (url.pathname === "/api/teamsdm") return send(res, 200, await sendTeamsDM(b.items, site, b.by));
        return send(res, 200, await sendTeams(b.items, site, b.by)); }
      catch (e) { if (e.code === 400) return send(res, 400, { error: e.message }); throw e; }
    }
    if (url.pathname === "/api/task" && req.method === "POST") {
      if (role === "view") return send(res, 403, { error: "This is a view-only login." });
      try { const b = await readBody(req); return send(res, 200, await saveTask(b, role, b.by)); }
      catch (e) { if (e.code === 400 || e.code === 403) return send(res, e.code, { error: e.message }); throw e; }
    }
    if (url.pathname === "/api/inbox") {
      if (role !== "admin") return send(res, 403, { error: "Only the admin login can see the Teams inbox." });
      await getRows(); await loadSettings();
      if (req.method === "GET") return send(res, 200, { items: inboxList(), ready: !!TEAMS_INBOX_KEY });
      try { const b = await readBody(req); return send(res, 200, await actInbox(b, b.by || "Admin")); }
      catch (e) { return send(res, e.code || 500, { error: e.message }); }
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
        const { rows: tk } = await (await db()).query("SELECT key, data FROM tracker_tasks");
        for (const r of tk) await callFlow(FLOW_SETTINGS_URL, { Key: "task:" + r.key, Value: JSON.stringify(r.data) });
      }
      cache = null;
      return send(res, 200, { ok: true, copied: n });
    }
      return send(res, 404, { error: "Not found" });
    }
    if (url.pathname === "/vendor/xlsx.js") {   // Excel writer for the Tasks download, served from here so no outside site is needed
      try { const f = require.resolve("xlsx/dist/xlsx.full.min.js");
        res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "public, max-age=86400" }); return fs.createReadStream(f).pipe(res); }
      catch { res.writeHead(404); return res.end(); }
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
