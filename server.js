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
const TEAM_PASSWORD = process.env.TEAM_PASSWORD || "ranker";
const SECRET = process.env.SESSION_SECRET || crypto.createHash("sha256").update("rs|" + TEAM_PASSWORD).digest("hex");
const DATABASE_URL = process.env.DATABASE_URL || "";
const EXCEL = !!(FLOW_GET_URL && FLOW_SAVE_URL);
// Where dates are kept: "excel" (through the flows), "db" (Render Postgres, temporary) or "demo" (memory only).
const MODE = EXCEL ? "excel" : DATABASE_URL ? "db" : "demo";
const DEMO = MODE === "demo";

const PLAN = JSON.parse(fs.readFileSync(path.join(__dirname, "plan.json"), "utf8"));
const DATE_COLS = ["T AI QC", "T SME Review", "T Correction", "T Final Setting",
  "O AI QC", "O SME Review", "O Correction", "O PDF QC", "O CMS Corrections", "O Print Ready",
  "Cover Page", "Full Book QC", "Ready for Publishing"];
const IDS = new Set(PLAN.rows.map(r => r.ID));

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
async function db() {
  if (pool) return pool;
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: DATABASE_URL, ssl: /render\.com|sslmode=require/.test(DATABASE_URL) ? { rejectUnauthorized: false } : false, max: 3 });
  await pool.query("CREATE TABLE IF NOT EXISTS tracker_rows (id TEXT PRIMARY KEY, data JSONB NOT NULL)");
  for (const r of PLAN.rows) await pool.query("INSERT INTO tracker_rows (id, data) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [r.ID, blankRow(r.ID)]);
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

async function getRows(force) {
  if (DEMO) return normalise(demoRows);
  if (MODE === "db") return normalise(await dbRows());
  if (!force && cache && Date.now() - cacheAt < 15000) return cache;
  const out = await callFlow(FLOW_GET_URL, { action: "get" });
  const list = Array.isArray(out) ? out : (out && (out.value || out.body || out.rows)) || [];
  cache = normalise(list); cacheAt = Date.now();
  return cache;
}

async function saveRow(p) {
  if (!IDS.has(p.ID)) throw new Error("Unknown row");
  // Start from the latest copy of the row in Excel and apply only what this person changed,
  // so two people working on the same chapter don't overwrite each other.
  const latest = (await getRows(Date.now() - cacheAt > 5000)).find(r => r.ID === p.ID) || {};
  const changed = new Set(Array.isArray(p.changed) ? p.changed : DATE_COLS);
  const body = { ID: p.ID };
  for (const c of DATE_COLS) {
    let v = changed.has(c) ? (p.values && p.values[c] ? String(p.values[c]) : "") : (latest[c] || "");
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error("Bad date for " + c);
    body[c] = toSerial(v);
  }
  const hold = p.holdChanged === false ? (latest.hold || "") : (p.hold || "");
  if (hold && !DATE_COLS.includes(hold)) throw new Error("Bad current status");
  body["Current status"] = hold;
  body["Updated by"] = String(p.by || "").slice(0, 60);
  body["Updated at"] = nowIST();
  if (DEMO) {
    const r = demoRows.find(x => x.ID === p.ID);
    Object.assign(r, body);
  } else if (MODE === "db") {
    await (await db()).query("UPDATE tracker_rows SET data = $2 WHERE id = $1", [p.ID, body]);
  } else {
    await callFlow(FLOW_SAVE_URL, body);
    cache = null;
  }
  return { ok: true, at: body["Updated at"] };
}

// ---------- auth ----------
const sign = v => crypto.createHmac("sha256", SECRET).update(v).digest("hex");
function authed(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)rs=([^;]+)/);
  if (!m) return false;
  const [t, s] = decodeURIComponent(m[1]).split(".");
  return s && s === sign(t) && Date.now() - Number(t) < 30 * 86400000;
}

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
      const b = await readBody(req);
      if (b.password !== TEAM_PASSWORD) return send(res, 401, { error: "Wrong password" });
      const t = String(Date.now());
      const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
      return send(res, 200, { ok: true }, { "Set-Cookie": `rs=${t}.${sign(t)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}` });
    }
    if (url.pathname.startsWith("/api/")) {
      if (!authed(req)) return send(res, 401, { error: "Sign in" });
      if (url.pathname === "/api/data" && req.method === "GET") {
        const rows = await getRows(url.searchParams.get("fresh") === "1");
        return send(res, 200, { demo: DEMO, mode: MODE, canSync: EXCEL && !!DATABASE_URL, rows, meta: PLAN.rows, plan: PLAN.plan, signoff: PLAN.signoff || {}, today: nowIST().slice(0, 10) });
      }
      if (url.pathname === "/api/save" && req.method === "POST") {
        return send(res, 200, await saveRow(await readBody(req)));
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
      if (!EXCEL || !DATABASE_URL) return send(res, 400, { error: "Needs both the flow addresses and DATABASE_URL set in Render" });
      let n = 0;
      for (const r of await dbRows()) {
        const row = { ...r, "Current status": r["Current status"] || r["On hold at"] || "" }; delete row["On hold at"];
        if (!DATE_COLS.some(c => row[c]) && !row["Current status"]) continue;
        await callFlow(FLOW_SAVE_URL, row); n++;
      }
      cache = null;
      return send(res, 200, { ok: true, copied: n });
    }
      return send(res, 404, { error: "Not found" });
    }
    if (url.pathname === "/healthz") return send(res, 200, { ok: true, demo: DEMO });
    let f = url.pathname === "/" ? "/index.html" : url.pathname;
    f = path.join(__dirname, "public", path.normalize(f).replace(/^(\.\.[/\\])+/, ""));
    if (!f.startsWith(path.join(__dirname, "public")) || !fs.existsSync(f)) f = path.join(__dirname, "public", "index.html");
    res.writeHead(200, { "Content-Type": TYPES[path.extname(f)] || "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    console.error(e);
    send(res, 502, { error: String(e.message || e) });
  }
}).listen(PORT, () => console.log(`Tracker on :${PORT} (storage: ${MODE})`));
