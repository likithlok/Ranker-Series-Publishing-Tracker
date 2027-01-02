// Reads "Done: ..." lines from Teams group-chat messages and matches them to a chapter (or book) and a step.
// Example: "Done: NEET M3 Physics Nuclei - Objective SME Review"   (exam and module can often be left out)
//          "Done: JEE M2 Chemistry book - Cover page on 22 Dec"
// Nothing here saves anything: the matches go to the admin's Inbox for approval.

const STEP_WORDS = [            // longest phrases first; [code, phrase]
  ["BQ", "book id and qr code generation"], ["BQ", "book id and qr"], ["BQ", "book id & qr"], ["BQ", "qr code generation"], ["BQ", "qr generation"], ["BQ", "book id"],
  ["F3", "ready for publishing"], ["F3", "ready to publish"], ["F3", "publishing"], ["F3", "crc"],
  ["F2", "full book qc"], ["F2", "book qc"],
  ["F1", "add cover page"], ["F1", "cover page"], ["F1", "cover"],
  ["OQ", "qr code placement"], ["OQ", "qr placement"], ["OQ", "qr code"], ["OQ", "qr"],
  ["O5", "cms corrections"], ["O5", "cms correction"], ["O5", "cms"],
  ["O4", "pdf qc academic"], ["O4", "pdf qc - academic"], ["O4", "academic pdf qc"], ["O4", "pdf academic"], ["O4", "academic qc"],
  ["OF", "pdf qc final"], ["OF", "pdf qc - final"], ["OF", "final pdf qc"], ["OF", "pdf final"], ["OF", "final qc"],
  ["PDF?", "pdf qc"], ["PDF?", "pdf"],
  ["O6", "print ready"], ["O6", "print"],
  ["T4", "final setting"], ["T4", "setting"],
  ["X3", "correction incorporation"], ["X3", "corrections incorporated"], ["X3", "correction incorporated"], ["X3", "corrections"], ["X3", "correction"],
  ["X2", "sme review"], ["X2", "sme"], ["X2", "review"],
  ["X1", "ai qc incorporation"], ["X1", "ai qc"], ["X1", "aiqc"], ["X1", "ai-qc"],
];
const BOOK_CODES = ["BQ", "F1", "F2", "F3"];
const SUBJECTS = { physics: "Physics", phy: "Physics", phys: "Physics", chemistry: "Chemistry", chem: "Chemistry", che: "Chemistry",
  biology: "Biology", bio: "Biology", mathematics: "Mathematics", maths: "Mathematics", math: "Mathematics", mat: "Mathematics" };
// Short names people use for chapters (from the team's own plans)
const ALIASES = { ecf: "electric charges and fields", epc: "electrostatic potential and capacitance", ce: "current electricity",
  mcm: "moving charges and magnetism", mm: "magnetism and matter", emi: "electromagnetic induction", ac: "alternating current",
  emw: "electromagnetic waves", ro: "ray optics", wo: "wave optics", dn: "dual nature", sc: "semiconductor", ep: "experimental physics" };
const STOP = new Set(["and", "of", "the", "a", "an", "in", "to", "for", "on", "with", "its", "their", "part", "chapter", "done", "completed", "complete", "finished"]);
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

function htmlToText(s) {
  return String(s || "").replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, " ")   // @mentions are not part of the update
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\r/g, "");
}
// Lines that report work: they start with "Done" (after any bullet or emoji)
// Two styles work: "Done: NEET Physics Nuclei - Objective SME Review" and the team's file-name style
// "JEE_Maths_G12_M-4_Definite Integrals_Theory_Final Setting Done". A line counts only if it says done
// and names an exam, subject or module, so chat like "is it done?" is ignored.
const DONE_RE = /\b(done|completed|complete|finished)\b/i;
const looksLikeUpdate = l => /\b(neet|jee)\b/i.test(l) || /\b(physics|phy|chemistry|chem|biology|bio|maths?|mathematics)\b/i.test(l) || /\bm(od(ule)?)?\s*-?\s*[1-6]\b/i.test(l);
function doneLines(text) {
  return htmlToText(text).split("\n").map(l => l.replace(/_/g, " ").replace(/\s+/g, " ").trim())
    .filter(l => !/\?\s*$/.test(l))   // questions are not updates
    .map(l => l.replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9)]+$/, ""))
    .filter(l => DONE_RE.test(l) && looksLikeUpdate(l))
    .map(l => l.replace(/^(done|completed|complete|finished)\s*[:\-–—]?\s*/i, "").replace(/\s*[:\-–—]?\s*\b(is\s+|are\s+)?(done|completed|complete|finished)\b\s*[.!]*$/i, "").trim()).filter(Boolean);
}
const addDays = (iso, n) => new Date(Date.parse(iso + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
function pickDate(s, msgDate) {
  let m;
  if (/\byesterday\b/i.test(s)) return { date: addDays(msgDate, -1), rest: s.replace(/\b(on\s+)?yesterday\b/i, " ") };
  if (/\btoday\b/i.test(s)) return { date: msgDate, rest: s.replace(/\b(on\s+)?today\b/i, " ") };
  if ((m = s.match(/\b(?:on\s+)?(\d{1,2})(?:st|nd|rd|th)?\s*[- ]?\s*(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?(?:\s*[-,]?\s*(\d{4}))?\b/i))) {
    const y = m[3] ? +m[3] : +msgDate.slice(0, 4), d = `${y}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, "0")}-${String(+m[1]).padStart(2, "0")}`;
    return { date: d > msgDate && !m[3] ? `${y - 1}${d.slice(4)}` : d, rest: s.replace(m[0], " ") };
  }
  if ((m = s.match(/\b(?:on\s+)?(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?\b/))) {
    let y = m[3] ? +m[3] : +msgDate.slice(0, 4); if (y < 100) y += 2000;
    const d = `${y}-${String(+m[2]).padStart(2, "0")}-${String(+m[1]).padStart(2, "0")}`;
    if (+m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31) return { date: d, rest: s.replace(m[0], " ") };
  }
  return { date: msgDate, rest: s };
}
const words = s => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w && !STOP.has(w));

// rows: [{ID, Exam, Module, Subject, Chapter, Book}], hasStep(ID, code) -> bool
function parseLine(line, msgDate, rows, hasStep) {
  const { date, rest } = pickDate(line, msgDate);
  let s = " " + rest.toLowerCase().replace(/_/g, " ").replace(/[–—]/g, "-").replace(/&/g, " & ").replace(/\bg\s*-?\s*1[12]\b/g, " ").replace(/\bgrade\s*1[12]\b/g, " ") + " ";
  const take = re => { const m = s.match(re); if (m) s = s.replace(m[0], " "); return m; };
  const exam = (take(/\b(neet|jee)\b/) || [])[1];
  const mm = take(/\b(?:m|mod|module)\s*-?\s*([1-6])\b/);
  const module = mm ? +mm[1] : null;
  let subject = null;
  for (const [w, sub] of Object.entries(SUBJECTS)) if (new RegExp(`\\b${w}\\b`).test(s)) { subject = sub; s = s.replace(new RegExp(`\\b${w}\\b`), " "); break; }
  const partM = take(/\b(theory|th|objective|obj|book)\b/);
  let part = partM ? ({ th: "theory", obj: "objective" }[partM[1]] || partM[1]) : null;
  let code = null;
  for (const [c, ph] of STEP_WORDS) {
    const re = new RegExp(`(^|[^a-z])${ph.replace(/[&]/g, "\\&").replace(/ /g, "\\s*")}([^a-z]|$)`);
    if (re.test(s)) { code = c; s = s.replace(re, " "); break; }
  }
  if (!code) return { error: "couldn't tell which step (e.g. Objective SME Review, PDF QC - Academic, Cover page)" };
  if (code === "PDF?") return { error: "PDF QC is now two steps: say PDF QC - Academic or PDF QC - Final", noRetry: true };
  const OBJ_STEPS = "AI QC, SME Review, Correction, PDF QC - Academic, CMS Correction, PDF QC - Final, QR Placement, Print Ready";
  const isBookStep = ["BQ", "F1", "F2", "F3"].includes(code);
  // Never guess the part: every chapter step must say Theory or Objective
  if (!isBookStep && part !== "theory" && part !== "objective")
    return { error: "please say Theory or Objective (e.g. ... · Evolution · Objective · PDF QC - Academic · Done)", noRetry: true };
  if (code.startsWith("X")) code = (part === "theory" ? "T" : "O") + code[1];
  if (code === "T4" && part === "objective") code = "O6";   // the team's "Objective Final setting" is Print Ready
  if (code[0] === "O" && part === "theory") return { error: "that is an Objective step, not Theory. Theory steps are: AI QC, SME Review, Correction, Final Setting", noRetry: true };
  const isBook = BOOK_CODES.includes(code);
  let pool = rows.filter(r => (!exam || r.Exam.toLowerCase() === exam) && (!module || r.Module === module) && (!subject || r.Subject === subject) && !!r.Book === isBook && hasStep(r.ID, code));
  if (isBook) {
    if (!subject) return { error: "say which subject's book" };
    if (pool.length > 1) return { error: !exam && !module ? "say NEET or JEE and the module" : !exam ? "say NEET or JEE" : "say which module (e.g. M-2)" };
    if (!pool.length) return { error: "no such book" };
    return { ID: pool[0].ID, code, date };
  }
  // chapter: compare what is left with chapter names
  const r1 = matchChapter(s, pool, subject, module, exam, code, date);
  if (r1.ID || r1.many || !module || r1.noRetry) return r1;
  // The module may be wrong: look in every module, and say where the chapter is
  const wide = rows.filter(r => (!exam || r.Exam.toLowerCase() === exam) && (!subject || r.Subject === subject) && !r.Book && hasStep(r.ID, code));
  const r2 = matchChapter(s, wide, subject, null, exam, code, date);
  if (r2.ID) { const m = rows.find(r => r.ID === r2.ID).Module; return { ...r2, note: `the message said Module ${module}, but this chapter is in Module ${m}` }; }
  return r1;
}
function matchChapter(s, pool, subject, module, exam, code, date) {
  let left = s.replace(/[-:,.]/g, " ");
  const all = /\ball(\s+chapters)?\b/.test(left);
  if (all) {
    if (!subject || !module) return { error: "for all chapters, say the subject and module", noRetry: true };
    if (!exam) return { error: "say NEET or JEE", noRetry: true };
    if (!pool.length) return { error: "no chapters match", noRetry: true };
    return { many: pool.map(r => r.ID), code, date };
  }
  const lw = words(left).map(w => ALIASES[w] ? words(ALIASES[w]) : [w]).flat();
  if (!lw.length) return { error: "couldn't tell which chapter", noRetry: true };
  const scored = pool.map(r => {
    const cw = words(r.Chapter); let hit = 0;
    for (const w of lw) if (cw.some(c => c === w || (w.length >= 4 && (c.startsWith(w) || w.startsWith(c))))) hit++;
    return { r, score: hit / Math.max(lw.length, 1) + hit / Math.max(cw.length, 1) * 0.5, hit };
  }).filter(x => x.hit > 0).sort((a, b) => b.score - a.score);
  if (!scored.length) return { error: "couldn't find that chapter" + (subject ? ` in ${subject}` : "") };
  const best = scored[0], ties = scored.filter(x => Math.abs(x.score - best.score) < 1e-9);
  if (ties.length > 1) {
    const exams = new Set(ties.map(x => x.r.Exam));
    if (exams.size > 1) return { error: "say NEET or JEE", noRetry: true };
    return { error: "the chapter name matches more than one chapter; write more of its name" };
  }
  return { ID: best.r.ID, code, date };
}
module.exports = { doneLines, parseLine, htmlToText };
