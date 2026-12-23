// ITCB yearly budget – API (Netlify Functions + Blobs)
import { getStore } from "@netlify/blobs";
import type { Config, Context } from "@netlify/functions";
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const store = () => getStore({ name: "itcb-budget", consistency: "strong" });
const TOKEN_DAYS = 14;
const KINDS = ["income", "expenses"] as const;
type Kind = (typeof KINDS)[number];
type Role = "admin" | "editor" | "viewer";
interface User { email: string; name: string; role: Role; salt: string; hash: string; mustChange?: boolean; created: string; lastLogin?: string; resetSentAt?: number; resetRequestedAt?: string }

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const fail = (msg: string, status = 400) => json({ error: msg }, status);

// ---------- secrets / tokens ----------
async function secret(): Promise<string> {
  const s = store();
  let v = await s.get("config/secret");
  if (!v) {
    const created = randomBytes(32).toString("hex");
    await s.set("config/secret", created, { onlyIfNew: true });
    v = (await s.get("config/secret")) || created;
  }
  return v;
}
const b64u = (s: string) => Buffer.from(s).toString("base64url");
async function signToken(email: string, ver: string) {
  const body = b64u(JSON.stringify({ e: email, v: ver, x: Date.now() + TOKEN_DAYS * 864e5 }));
  const sig = createHmac("sha256", await secret()).update(body).digest("base64url");
  return `${body}.${sig}`;
}
async function readToken(tok: string | null) {
  if (!tok) return null;
  const [body, sig] = tok.split(".");
  if (!body || !sig) return null;
  const good = createHmac("sha256", await secret()).update(body).digest("base64url");
  if (good.length !== sig.length || !timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.x > Date.now() ? p : null;
  } catch { return null; }
}
function hashPw(pw: string, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(pw, salt, 64).toString("hex") };
}
function checkPw(pw: string, u: User) {
  const h = scryptSync(pw, u.salt, 64);
  const ref = Buffer.from(u.hash, "hex");
  return ref.length === h.length && timingSafeEqual(ref, h);
}
const pwVer = (u: User) => u.hash.slice(0, 10); // changing password invalidates old tokens
const pubUser = (u: User) => ({ email: u.email, name: u.name, role: u.role, mustChange: !!u.mustChange, created: u.created, lastLogin: u.lastLogin || null, resetRequestedAt: u.resetRequestedAt || null });
const normEmail = (e: unknown) => String(e || "").trim().toLowerCase();
const pwOk = (p: unknown) => typeof p === "string" && p.length >= 8;

// ---------- password reset by email (v1.5) ----------
const RESET_MINUTES = 60;
const RESET_COOLDOWN_MS = 60e3;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
async function getResets(): Promise<Record<string, { e: string; exp: number }>> {
  const all = ((await store().get("resets", { type: "json" })) as Record<string, { e: string; exp: number }>) || {};
  for (const [k, v] of Object.entries(all)) if (!v || v.exp < Date.now()) delete all[k];
  return all;
}
// the link goes back to the address the user came from, but only to hosts of this site
function siteOrigin(req: Request) {
  const host = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "").toLowerCase();
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return `http://${host}`;
  if (/^[a-z0-9.-]+\.(itcb\.org\.il|netlify\.app)$/.test(host)) return `https://${host}`;
  return (Netlify.env.get("URL") || "https://itcb-yearly-budget.itcb.org.il").replace(/\/$/, "");
}
async function sendMail(to: string, subject: string, html: string) {
  const res = await fetch(Netlify.env.get("RESEND_API_URL") || "https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${Netlify.env.get("RESEND_API_KEY")}`, "content-type": "application/json" },
    body: JSON.stringify({ from: Netlify.env.get("MAIL_FROM") || "ITCB <noreply@itcb.org.il>", to: [to], subject, html }),
  });
  if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
}
const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const resetMail = (name: string, link: string) => `<!doctype html><html dir="rtl" lang="he"><body style="margin:0;background:#f3f5fa;font-family:Arial,Helvetica,sans-serif;color:#1d2440">
<div style="max-width:520px;margin:24px auto;background:#fff;border-radius:16px;padding:28px 26px;direction:rtl;text-align:right">
<h2 style="margin:0 0 12px;font-size:20px;color:#1f2a5c">איפוס סיסמה</h2>
<p style="margin:0 0 10px;font-size:15px;line-height:1.6">שלום ${escHtml(name)},</p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.6">קיבלנו בקשה לאיפוס הסיסמה שלך למערכת התקציב השנתי של ITCB. לבחירת סיסמה חדשה לחץ על הכפתור:</p>
<p style="margin:0 0 18px"><a href="${link}" style="display:inline-block;background:#1f2a5c;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px">בחירת סיסמה חדשה</a></p>
<p style="margin:0 0 8px;font-size:13px;color:#5b6380;line-height:1.6">הקישור תקף לשעה אחת ולשימוש אחד בלבד.</p>
<p style="margin:0;font-size:13px;color:#5b6380;line-height:1.6">אם לא ביקשת איפוס, אפשר להתעלם מהמייל הזה. הסיסמה שלך לא תשתנה.</p>
</div></body></html>`;

// ---------- users ----------
async function getUsers(): Promise<User[]> {
  return ((await store().get("users", { type: "json" })) as User[]) || [];
}
async function saveUsers(users: User[]) { await store().setJSON("users", users); }
// setup stays open until the first admin has logged in once (and no data exists yet),
// so a mistyped password at setup can be fixed by running setup again
async function setupOpen() {
  const users = await getUsers();
  if (!users.length) return true;
  return users.length === 1 && !users[0].lastLogin && (await listYears()).length === 0;
}

// ---------- year docs (optimistic concurrency) ----------
const yearKey = (y: string) => `year/${y}`;
const validYear = (y: string) => /^\d{4}$/.test(y);
function emptyDoc(year: string) {
  return { year, income: [], expenses: [], invoices: [], settings: defaultSettings(), updatedAt: new Date().toISOString(), updatedBy: "" };
}
function defaultSettings() {
  return {
    openingBalance: 0,
    bank: { deposits: 0, checking: 0, eur: 0, usd: 0, eurRate: 0, usdRate: 0 },
    balanceTitle: "",
    notes: "יתרות בבנק אינן משקפות הכנסות והוצאות נוספות שטרם בוצעו ביום הבדיקה.\nהון העמותה מומר לאורך השנים לאירו לכן רגיש מאוד לשערים, ייתכנו הפסדים ורווחים שאינם מוצגים בתקציב.",
    expFilter: { status: ["לא התקיים"], priority: [], impl: [], emergency: [] }, // excluded values
  };
}
async function readYear(y: string) {
  const r = await store().getWithMetadata(yearKey(y), { type: "json" });
  return r === null ? null : { doc: r.data as any, etag: r.etag };
}
async function mutateYear(y: string, fn: (doc: any) => void | string, who: string) {
  for (let i = 0; i < 6; i++) {
    const cur = await readYear(y);
    if (!cur) return { error: "השנה לא קיימת", status: 404 };
    const err = fn(cur.doc);
    if (typeof err === "string") return { error: err, status: 400 };
    cur.doc.updatedAt = new Date().toISOString();
    cur.doc.updatedBy = who;
    const { modified } = await store().setJSON(yearKey(y), cur.doc, { onlyIfMatch: cur.etag });
    if (modified) return { doc: cur.doc };
    await new Promise((r) => setTimeout(r, 80 + Math.random() * 150));
  }
  return { error: "התנגשות בשמירה, נסה שוב", status: 409 };
}
async function listYears(): Promise<string[]> {
  const { blobs } = await store().list({ prefix: "year/" });
  return blobs.map((b) => b.key.slice(5)).filter(validYear).sort();
}

// ---------- row sanitizing ----------
const MAX_STR = 4000;
function cleanRow(input: any) {
  const out: Record<string, string | number | null> = {};
  if (!input || typeof input !== "object") return out;
  for (const [k, v] of Object.entries(input)) {
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,30}$/.test(k) || ["id", "updatedAt", "updatedBy"].includes(k)) continue;
    if (v === null || v === undefined || v === "") out[k] = null;
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else out[k] = String(v).slice(0, MAX_STR);
  }
  return out;
}
const newId = () => randomBytes(6).toString("hex");
function cleanDoc(year: string, body: any) {
  const doc: any = emptyDoc(year);
  for (const k of KINDS) {
    doc[k] = Array.isArray(body?.[k]) ? body[k].slice(0, 5000).map((r: any) => ({ ...cleanRow(r), id: newId() })) : [];
  }
  if (body?.settings && typeof body.settings === "object") doc.settings = mergeSettings(doc.settings, body.settings);
  return doc;
}
function mergeSettings(base: any, s: any) {
  const out = { ...base };
  if (s.openingBalance !== undefined) out.openingBalance = Number(s.openingBalance) || 0;
  if (s.bank && typeof s.bank === "object") {
    out.bank = { ...base.bank };
    for (const k of Object.keys(base.bank)) if (s.bank[k] !== undefined) out.bank[k] = Number(s.bank[k]) || 0;
  }
  if (typeof s.notes === "string") out.notes = s.notes.slice(0, 5000);
  if (typeof s.balanceTitle === "string") out.balanceTitle = s.balanceTitle.slice(0, 200);
  if (s.options && typeof s.options === "object") {
    out.options = {};
    for (const k of ["income", "expenses"]) {
      if (!s.options[k] || typeof s.options[k] !== "object") continue;
      out.options[k] = {};
      for (const [f, arr] of Object.entries(s.options[k])) if (/^[a-zA-Z]{1,30}$/.test(f) && Array.isArray(arr)) out.options[k][f] = [...new Set((arr as any[]).map((x) => String(x).trim().slice(0, 120)).filter(Boolean))].slice(0, 500);
    }
  }
  if (s.categories && typeof s.categories === "object") {
    out.categories = {};
    for (const k of ["income", "expenses"]) if (Array.isArray(s.categories[k])) out.categories[k] = [...new Set(s.categories[k].map((x: any) => String(x).trim().slice(0, 120)).filter(Boolean))].slice(0, 300);
  }
  if (s.expFilter && typeof s.expFilter === "object") {
    const f: any = {};
    for (const k of ["status", "priority", "impl", "emergency"]) f[k] = Array.isArray(s.expFilter[k]) ? s.expFilter[k].map((x: any) => String(x)).slice(0, 50) : [];
    out.expFilter = f;
  }
  return out;
}

// ---------- invoices ----------
const invKey = (y: string, id: string) => `inv/${y}/${id}`;
const shareKey = (t: string) => `share/${t}`;
const shareReportKey = (t: string) => `sharefile/${t}/report`;
const MAX_FILE = 4.4 * 1024 * 1024;
const MIME_OK = ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "image/gif"];
const DONE = "בוצע";
function cleanInvMeta(b: any) {
  const o: any = {};
  for (const k of ["supplier", "invoiceNo", "detail", "notes"]) if (b?.[k] !== undefined) o[k] = b[k] === null ? null : String(b[k]).slice(0, 500);
  if (b?.date !== undefined) o.date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date)) ? String(b.date) : null;
  if (b?.amount !== undefined) o.amount = b.amount === null || b.amount === "" ? null : Number.isFinite(Number(b.amount)) ? Number(b.amount) : null;
  return o;
}
// link an invoice to an expense row: existing forecast row, or a new row
function applyInvoice(doc: any, inv: any, apply: any, stamp: any) {
  if (!apply) return;
  const month = inv.date ? Number(inv.date.slice(5, 7)) : null;
  if (apply.expenseId) {
    const row = doc.expenses.find((r: any) => r.id === apply.expenseId);
    if (!row) return "שורת ההוצאה לא נמצאה (אולי נמחקה)";
    if (apply.linkOnly) { inv.expenseId = row.id; return; } // file attached from the expense form: row already saved
    row.status = DONE;
    if (inv.amount !== null && inv.amount !== undefined) row.amount = inv.amount;
    if (inv.invoiceNo) row.ref = inv.invoiceNo;
    if (month) row.month = month;
    Object.assign(row, stamp);
    inv.expenseId = row.id;
  } else if (apply.newRow) {
    const r = cleanRow(apply.newRow);
    const serial = Math.max(0, ...doc.expenses.map((x: any) => Number(x.serial) || 0)) + 1;
    const row = { serial, year: Number(doc.year), detail: inv.supplier || null, ...r, status: DONE, amount: inv.amount ?? r.amount ?? null, ref: inv.invoiceNo || r.ref || null, month: month || r.month || null, id: newId(), ...stamp };
    doc.expenses.push(row);
    inv.expenseId = row.id;
  }
}
async function getConfig() {
  return ((await store().get("config/app", { type: "json" })) as any) || { accountantEmail: "", accountantName: "" };
}

// ---------- handler ----------
// ---------- activity log (יומן שינויים) ----------
type LogEntry = { t: string; who: string; email?: string; action: string; year?: string; kind?: string; text?: string; changes?: { f: string; from: any; to: any }[]; meta?: any };
const LOG_FIELDS_SKIP = new Set(["id", "updatedAt", "updatedBy"]);
function diffRows(a: any, b: any) {
  const out: { f: string; from: any; to: any }[] = [];
  for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
    if (LOG_FIELDS_SKIP.has(k)) continue;
    const x = a?.[k] ?? null, y = b?.[k] ?? null;
    if (String(x) !== String(y)) out.push({ f: k, from: x, to: y });
  }
  return out;
}
async function writeLog(entries: LogEntry[]) {
  if (!entries.length) return;
  const key = `log/${new Date().toISOString().slice(0, 7)}`;
  for (let i = 0; i < 6; i++) {
    const cur = await store().getWithMetadata(key, { type: "json" });
    const list = ((cur?.data as LogEntry[]) || []).concat(entries).slice(-5000);
    const { modified } = await store().setJSON(key, list, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (modified) return;
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 120));
  }
}
const KL: any = { income: "הכנסה", expenses: "הוצאה" };
const OPTION_FIELDS: Record<string, string[]> = {
  income: ["category", "status", "body", "level", "training", "price", "sector", "client"],
  expenses: ["category", "classification", "status", "priority", "manager", "impl", "emergency"],
};
const FIELD_HE: Record<string, string> = { category: "קטגוריה", status: "תחזית/בוצע", body: "גוף", level: "רמת הסמכה/סיווג", training: "הדרכה", price: "מחיר", sector: "מגזר", client: "לקוח", classification: "סיווג", priority: "עדיפות", manager: "מנהל תקציב", impl: "יישום", emergency: "עדכון חירום" };
const SYSTEM_STATUSES = ["תחזית", "בוצע", "לא התקיים"];
// a value typed on a row is added to that field's managed list (when the list is managed)
function syncOptions(doc: any, kind: string, row: any) {
  const opts = doc.settings?.options?.[kind];
  if (!opts) return;
  for (const f of OPTION_FIELDS[kind]) {
    const v = row[f] === null || row[f] === undefined ? "" : String(row[f]).trim();
    if (v && Array.isArray(opts[f]) && !opts[f].includes(v)) opts[f].push(v);
  }
}
const invSummary = (i: any) => [i?.supplier, i?.invoiceNo ? "#" + i.invoiceNo : null, i?.amount != null ? `₪${i.amount}` : null].filter(Boolean).join(" · ");
const rowSummary = (r: any) => [r?.detail, r?.category, r?.amount != null ? `₪${r.amount}` : null].filter(Boolean).join(" · ").slice(0, 160);

export default async (req: Request, context: Context) => {
  const L: LogEntry[] = [];
  const res = await handle(req, context, L);
  if (res.status < 300 && L.length) { try { await writeLog(L); } catch (e) { console.error("log failed", e); } }
  return res;
};

async function handle(req: Request, context: Context, L: LogEntry[]): Promise<Response> {
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const m = req.method;
  let body: any = {};
  if (m !== "GET" && m !== "DELETE") body = await req.json().catch(() => ({}));

  try {
    // ----- public -----
    if (parts[0] === "status" && m === "GET") {
      return json({ needsSetup: await setupOpen() });
    }
    if (parts[0] === "setup" && m === "POST") {
      const cur = await store().getWithMetadata("users", { type: "json" });
      if (!(await setupOpen())) return fail("המערכת כבר הוגדרה", 403);
      const email = normEmail(body.email);
      if (!email.includes("@")) return fail("מייל לא תקין");
      if (!pwOk(body.password)) return fail("סיסמה של 8 תווים לפחות");
      const u: User = { email, name: String(body.name || email.split("@")[0]).slice(0, 80), role: "admin", ...hashPw(body.password), mustChange: !!body.mustChange, created: new Date().toISOString() };
      const { modified } = await store().setJSON("users", [u], cur === null ? { onlyIfNew: true } : { onlyIfMatch: cur.etag });
      if (!modified) return fail("המערכת כבר הוגדרה", 403);
      L.push({ t: new Date().toISOString(), who: u.name, email, action: "setup", text: "הגדרה ראשונית של המערכת" });
      return json({ ok: true });
    }
    if (parts[0] === "login" && m === "POST") {
      const users = await getUsers();
      const email = normEmail(body.email);
      const u = users.find((x) => x.email === email);
      if (!u || typeof body.password !== "string" || !checkPw(body.password, u)) {
        await new Promise((r) => setTimeout(r, 400));
        return fail("מייל או סיסמה שגויים", 401);
      }
      u.lastLogin = new Date().toISOString();
      await saveUsers(users);
      L.push({ t: u.lastLogin, who: u.name || u.email, email: u.email, action: "login", text: "כניסה למערכת" });
      return json({ token: await signToken(u.email, pwVer(u)), user: pubUser(u) });
    }

    // ----- public: forgot password -> one-time link by email (v1.5) -----
    if (parts[0] === "forgot" && m === "POST") {
      const email = normEmail(body.email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("כתובת מייל לא תקינה");
      const users = await getUsers();
      const u = users.find((x) => x.email === email);
      // default (no mail service configured): the request goes to the admins inside the site
      if (!Netlify.env.get("RESEND_API_KEY")) {
        if (u && !u.resetRequestedAt) {
          u.resetRequestedAt = new Date().toISOString();
          await saveUsers(users);
          L.push({ t: u.resetRequestedAt, who: u.name || u.email, email: u.email, action: "password.request", text: "בקשת איפוס סיסמה מהמנהל" });
        }
        return json({ ok: true, via: "admin" });
      }
      // same answer whether or not the email exists, so the form can't be used to discover users
      if (u && !(u.resetSentAt && Date.now() - u.resetSentAt < RESET_COOLDOWN_MS)) {
        const token = randomBytes(32).toString("base64url");
        const resets = await getResets();
        for (const [k, v] of Object.entries(resets)) if (v.e === u.email) delete resets[k];
        resets[sha(token)] = { e: u.email, exp: Date.now() + RESET_MINUTES * 60e3 };
        try {
          await sendMail(u.email, "ITCB · איפוס סיסמה למערכת התקציב השנתי", resetMail(u.name || u.email, `${siteOrigin(req)}/#reset=${token}`));
        } catch (e) {
          console.error("reset mail failed", e);
          return fail("שליחת המייל נכשלה. נסה שוב בעוד כמה דקות או פנה למנהל המערכת.", 502);
        }
        await store().setJSON("resets", resets);
        u.resetSentAt = Date.now();
        await saveUsers(users);
        L.push({ t: new Date().toISOString(), who: u.name || u.email, email: u.email, action: "password.forgot", text: "בקשת קישור לאיפוס סיסמה במייל" });
      }
      return json({ ok: true, via: "email" });
    }
    if (parts[0] === "reset" && m === "POST") {
      const token = typeof body.token === "string" ? body.token.slice(0, 200) : "";
      const resets = await getResets();
      const entry = token ? resets[sha(token)] : undefined;
      const bad = "הקישור לאיפוס אינו תקף או שכבר נעשה בו שימוש. בקש קישור חדש.";
      if (!entry) return fail(bad);
      if (!pwOk(body.password)) return fail("סיסמה של 8 תווים לפחות");
      const users = await getUsers();
      const u = users.find((x) => x.email === entry.e);
      delete resets[sha(token)];
      if (!u) { await store().setJSON("resets", resets); return fail(bad); }
      // a new hash changes pwVer, which ends every older session of this user
      Object.assign(u, hashPw(String(body.password).slice(0, 200)), { mustChange: false });
      delete u.resetSentAt; delete u.resetRequestedAt;
      await saveUsers(users);
      await store().setJSON("resets", resets);
      L.push({ t: new Date().toISOString(), who: u.name || u.email, email: u.email, action: "password.reset", text: "איפוס סיסמה דרך קישור במייל" });
      return json({ ok: true, email: u.email });
    }

    // ----- public: accountant share links -----
    if (parts[0] === "share" && m === "GET" && parts[1]) {
      const sh: any = await store().get(shareKey(parts[1]), { type: "json" });
      if (!sh) return fail("הקישור לא קיים או בוטל", 404);
      if (Date.parse(sh.expires) < Date.now()) return fail("תוקף הקישור פג", 410);
      const cur = await readYear(sh.year);
      const invs = (cur?.doc.invoices || []).filter((i: any) => sh.invoiceIds.includes(i.id));
      if (!parts[2]) {
        return json({
          year: sh.year, title: sh.title, note: sh.note || "", createdAt: sh.createdAt, expires: sh.expires, createdBy: sh.createdBy,
          report: sh.hasReport ? { name: sh.reportName } : null,
          files: invs.map((i: any) => ({ id: i.id, fileName: i.fileName, mime: i.mime, size: i.size, supplier: i.supplier, invoiceNo: i.invoiceNo, date: i.date, amount: i.amount })),
        });
      }
      if (parts[2] === "report" && sh.hasReport) {
        const data = await store().get(shareReportKey(parts[1]), { type: "arrayBuffer" });
        if (!data) return fail("הדוח לא נמצא", 404);
        return new Response(data, { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(sh.reportName)}`, "cache-control": "no-store" } });
      }
      if (parts[2] === "file" && parts[3]) {
        const inv = invs.find((i: any) => i.id === parts[3]);
        if (!inv) return fail("הקובץ לא נמצא", 404);
        const data = await store().get(invKey(sh.year, inv.id), { type: "arrayBuffer" });
        if (!data) return fail("הקובץ לא נמצא", 404);
        return new Response(data, { headers: { "content-type": inv.mime, "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(inv.fileName)}`, "cache-control": "no-store" } });
      }
      return fail("נתיב לא קיים", 404);
    }

    // ----- authenticated -----
    const tok = await readToken((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") || null);
    if (!tok) return fail("נדרשת התחברות", 401);
    const users = await getUsers();
    const me = users.find((u) => u.email === tok.e);
    if (!me || pwVer(me) !== tok.v) return fail("נדרשת התחברות", 401);
    const canEdit = me.role === "admin" || me.role === "editor";
    const isAdmin = me.role === "admin";
    const who = me.name || me.email;
    const log = (e: Omit<LogEntry, "t" | "who" | "email">) => L.push({ t: new Date().toISOString(), who, email: me.email, ...e });

    if (parts[0] === "me" && m === "GET") return json({ user: pubUser(me), resetRequests: isAdmin ? users.filter((u) => u.resetRequestedAt).length : 0 });

    if (parts[0] === "password" && m === "POST") {
      if (!me.mustChange && (typeof body.current !== "string" || !checkPw(body.current, me))) return fail("הסיסמה הנוכחית שגויה");
      if (!pwOk(body.password)) return fail("סיסמה של 8 תווים לפחות");
      Object.assign(me, hashPw(body.password), { mustChange: false });
      await saveUsers(users);
      log({ action: "password", text: "שינוי סיסמה אישית" });
      return json({ token: await signToken(me.email, pwVer(me)), user: pubUser(me) });
    }

    // users management
    if (parts[0] === "users") {
      if (!isAdmin) return fail("אין הרשאה", 403);
      if (m === "GET") return json({ users: users.map(pubUser) });
      if (m === "POST") {
        const email = normEmail(body.email);
        if (!email.includes("@")) return fail("מייל לא תקין");
        if (users.some((u) => u.email === email)) return fail("משתמש עם מייל זה כבר קיים");
        if (!pwOk(body.password)) return fail("סיסמה זמנית של 8 תווים לפחות");
        const role: Role = ["admin", "editor", "viewer"].includes(body.role) ? body.role : "viewer";
        users.push({ email, name: String(body.name || "").slice(0, 80) || email.split("@")[0], role, ...hashPw(body.password), mustChange: true, created: new Date().toISOString() });
        await saveUsers(users);
        log({ action: "user.add", text: `הוספת משתמש ${email} (${role})` });
        return json({ users: users.map(pubUser) });
      }
      const target = users.find((u) => u.email === normEmail(parts[1]));
      if (!target) return fail("משתמש לא נמצא", 404);
      if (m === "PUT") {
        const before = { role: target.role, name: target.name };
        if (body.role && ["admin", "editor", "viewer"].includes(body.role)) {
          if (target.role === "admin" && body.role !== "admin" && users.filter((u) => u.role === "admin").length === 1) return fail("חייב להישאר לפחות מנהל אחד");
          target.role = body.role;
        }
        if (typeof body.name === "string" && body.name.trim()) target.name = body.name.trim().slice(0, 80);
        if (body.password !== undefined) {
          if (!pwOk(body.password)) return fail("סיסמה זמנית של 8 תווים לפחות");
          Object.assign(target, hashPw(body.password), { mustChange: true });
          delete target.resetRequestedAt;
        }
        await saveUsers(users);
        log({ action: "user.update", text: `עדכון משתמש ${target.email}${body.password !== undefined ? " – איפוס סיסמה" : ""}`, changes: diffRows(before, { role: target.role, name: target.name }) });
        return json({ users: users.map(pubUser) });
      }
      if (m === "DELETE") {
        if (target.email === me.email) return fail("לא ניתן למחוק את עצמך");
        if (target.role === "admin" && users.filter((u) => u.role === "admin").length === 1) return fail("חייב להישאר לפחות מנהל אחד");
        const rest = users.filter((u) => u !== target);
        await saveUsers(rest);
        log({ action: "user.delete", text: `מחיקת משתמש ${target.email}` });
        return json({ users: rest.map(pubUser) });
      }
    }

    // activity log
    if (parts[0] === "log" && m === "GET") {
      const { blobs } = await store().list({ prefix: "log/" });
      const months = blobs.map((b) => b.key.slice(4)).sort().reverse();
      const month = /^\d{4}-\d{2}$/.test(String(url.searchParams.get("month"))) ? String(url.searchParams.get("month")) : months[0];
      const entries = month ? (((await store().get(`log/${month}`, { type: "json" })) as LogEntry[]) || []) : [];
      return json({ months, month: month || null, entries: entries.slice().reverse() });
    }

    // app config (accountant details)
    if (parts[0] === "config") {
      if (m === "GET") return json({ config: await getConfig() });
      if (m === "PUT") {
        if (!canEdit) return fail("אין הרשאה", 403);
        const c = await getConfig();
        if (typeof body.accountantEmail === "string") c.accountantEmail = body.accountantEmail.trim().slice(0, 200);
        if (typeof body.accountantName === "string") c.accountantName = body.accountantName.trim().slice(0, 100);
        const before = await getConfig();
        await store().setJSON("config/app", c);
        log({ action: "config", text: "עדכון פרטי רואה החשבון", changes: diffRows(before, c) });
        return json({ config: c });
      }
    }

    // years
    if (parts[0] === "years") {
      const y = parts[1];
      if (!y) {
        if (m === "GET") {
          const years = await listYears();
          const locked: Record<string, any> = {};
          for (const yy of years) { const d = await readYear(yy); if (d?.doc.locked) locked[yy] = d.doc.locked; }
          return json({ years, locked });
        }
        if (m === "POST") {
          if (!canEdit) return fail("אין הרשאה", 403);
          const year = String(body.year || "");
          if (!validYear(year)) return fail("שנה לא תקינה");
          let doc: any;
          if (body.data) doc = cleanDoc(year, body.data);
          else if (body.copyFrom && validYear(String(body.copyFrom))) {
            const src = await readYear(String(body.copyFrom));
            if (!src) return fail("שנת המקור לא קיימת");
            doc = cleanDoc(year, { expenses: body.copyRows ? src.doc.expenses : [], income: body.copyRows ? src.doc.income : [], settings: src.doc.settings });
            if (body.copyRows) {
              for (const r of doc.expenses) { r.status = "תחזית"; if (r.year) r.year = Number(year); r.ref = null; }
              for (const r of doc.income) { r.status = "תחזית"; r.receipt = null; r.date = null; }
            }
          } else doc = emptyDoc(year);
          doc.updatedBy = who;
          const { modified } = await store().setJSON(yearKey(year), doc, { onlyIfNew: !body.replace });
          if (!modified) return fail("השנה כבר קיימת");
          log({ action: "year.create", year, text: body.data ? `יצירת שנת ${year} מייבוא קובץ (${doc.income.length} הכנסות, ${doc.expenses.length} הוצאות)` : body.copyFrom ? `יצירת שנת ${year} מהעתקת ${body.copyFrom}` : `יצירת שנת ${year} ריקה` });
          return json({ doc, years: await listYears() });
        }
        return fail("בקשה לא נתמכת", 405);
      }
      if (!validYear(y)) return fail("שנה לא תקינה");

      // lock / unlock a year (admin only)
      if (parts[2] === "lock" && (m === "POST" || m === "DELETE")) {
        if (!isAdmin) return fail("רק מנהל יכול לנעול או לפתוח שנה", 403);
        const lock = m === "POST";
        const r = await mutateYear(y, (doc) => { doc.locked = lock ? { by: who, at: new Date().toISOString(), note: String(body.note || "").slice(0, 300) } : null; }, who);
        if (r.error) return fail(r.error, r.status);
        log({ action: lock ? "year.lock" : "year.unlock", year: y, text: lock ? `נעילת שנת ${y}${body.note ? " – " + String(body.note).slice(0, 100) : ""}` : `פתיחת הנעילה של שנת ${y}` });
        return json({ doc: r.doc });
      }
      // any other change to a locked year is refused (GET and accountant share links stay available)
      if (m !== "GET" && !(parts[2] === "shares")) {
        const cur = await readYear(y);
        if (cur?.doc.locked) return fail(`שנת ${y} נעולה לעריכה${cur.doc.locked.by ? " (ננעלה ע״י " + cur.doc.locked.by + ")" : ""}. מנהל יכול לפתוח אותה בהגדרות.`, 423);
      }

      if (parts.length === 2) {
        if (m === "GET") {
          const cur = await readYear(y);
          return cur ? json({ doc: cur.doc }) : fail("השנה לא קיימת", 404);
        }
        if (m === "PUT") { // replace whole year (import)
          if (!canEdit) return fail("אין הרשאה", 403);
          const doc = cleanDoc(y, body.data || {});
          doc.updatedBy = who;
          const prev = await readYear(y);
          doc.invoices = prev?.doc.invoices || []; // invoice files are kept on import
          await store().setJSON(yearKey(y), doc);
          log({ action: "year.import", year: y, text: `ייבוא קובץ שהחליף את נתוני ${y} (${doc.income.length} הכנסות, ${doc.expenses.length} הוצאות)` });
          return json({ doc });
        }
        if (m === "DELETE") {
          if (!isAdmin) return fail("רק מנהל יכול למחוק שנה", 403);
          await store().delete(yearKey(y));
          const { blobs } = await store().list({ prefix: `inv/${y}/` });
          for (const b of blobs) await store().delete(b.key);
          log({ action: "year.delete", year: y, text: `מחיקת שנת ${y}` });
          return json({ years: await listYears() });
        }
      }
      if (!canEdit && m !== "GET") return fail("אין הרשאה לעריכה", 403);

      if (parts[2] === "settings" && m === "PUT") {
        let before: any = null, after: any = null;
        const r = await mutateYear(y, (doc) => { before = doc.settings || defaultSettings(); doc.settings = mergeSettings(before, body); after = doc.settings; }, who);
        if (r.error) return fail(r.error, r.status);
        const flat = (o: any) => ({ openingBalance: o.openingBalance, notes: o.notes, balanceTitle: o.balanceTitle, ...Object.fromEntries(Object.entries(o.bank || {}).map(([k, v]) => ["bank." + k, v])), ...Object.fromEntries(Object.entries(o.expFilter || {}).map(([k, v]) => ["expFilter." + k, (v as any[]).join(", ")])) });
        const ch = diffRows(flat(before), flat(after));
        if (ch.length) log({ action: "settings", year: y, text: "עדכון הגדרות שנה", changes: ch });
        return json({ doc: r.doc });
      }

      // value lists (categories, status, body, level...): add / rename / delete (moving rows)
      if ((parts[2] === "options" || parts[2] === "categories") && m === "PUT") {
        const kind = body.kind as Kind;
        if (!KINDS.includes(kind)) return fail("סוג לא תקין");
        const field = String(body.field || "category");
        if (!OPTION_FIELDS[kind].includes(field)) return fail("שדה לא תקין");
        const name = String(body.name ?? "").trim().slice(0, 120), to = String(body.to ?? "").trim().slice(0, 120);
        if (!name) return fail("חסר ערך");
        if (field === "status" && SYSTEM_STATUSES.includes(name) && body.op !== "add") return fail(`"${name}" הוא ערך מערכת שהחישובים נשענים עליו ולא ניתן לשנות או למחוק אותו`);
        const typed = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v);
        let moved = 0;
        const stamp = { updatedAt: new Date().toISOString(), updatedBy: who };
        const r = await mutateYear(y, (doc) => {
          doc.settings = doc.settings || defaultSettings();
          const opts = doc.settings.options || {};
          opts[kind] = opts[kind] || {};
          const legacy = field === "category" ? doc.settings.categories?.[kind] : undefined;
          const list: string[] = Array.isArray(opts[kind][field]) ? opts[kind][field] : Array.isArray(legacy) ? legacy.slice()
            : ([...new Set(doc[kind].map((x: any) => String(x[field] ?? "").trim()).filter(Boolean))] as string[]);
          const same = (row: any) => String(row[field] ?? "").trim() === name;
          if (body.op === "add") {
            if (list.includes(name)) return "הערך כבר קיים";
            list.push(name);
          } else if (body.op === "rename") {
            if (!to) return "חסר ערך חדש";
            for (const row of doc[kind]) if (same(row)) { row[field] = typed(to); Object.assign(row, stamp); moved++; }
            const i = list.indexOf(name); if (i >= 0) list.splice(i, 1);
            if (!list.includes(to)) list.push(to);
          } else if (body.op === "delete") {
            const used = doc[kind].filter(same);
            if (used.length && !to && !body.clear) return `יש ${used.length} שורות עם הערך – יש לבחור לאן להעביר אותן`;
            for (const row of used) { row[field] = to ? typed(to) : null; Object.assign(row, stamp); moved++; }
            const i = list.indexOf(name); if (i >= 0) list.splice(i, 1);
            if (to && !list.includes(to)) list.push(to);
          } else return "פעולה לא תקינה";
          opts[kind][field] = list;
          doc.settings.options = opts;
          if (field === "category" && doc.settings.categories) delete doc.settings.categories[kind];
        }, who);
        if (r.error) return fail(r.error, r.status);
        const fl = `${FIELD_HE[field] || field} (${kind === "income" ? "הכנסות" : "הוצאות"})`;
        log({ action: "category." + body.op, year: y, kind, text: body.op === "add" ? `הוספת ערך "${name}" ל${fl}` : body.op === "rename" ? `שינוי ערך ב${fl}: "${name}" ← "${to}" (${moved} שורות)` : `מחיקת ערך "${name}" מ${fl}${moved ? ` – ${moved} שורות ${to ? `הועברו ל-"${to}"` : "נוקו"}` : ""}` });
        return json({ doc: r.doc });
      }
      if (parts[2] === "invoices") {
        const invId = parts[3];
        const stamp = { updatedAt: new Date().toISOString(), updatedBy: who };
        if (m === "GET" && invId && parts[4] === "file") {
          const cur = await readYear(y);
          const inv = cur?.doc.invoices?.find((i: any) => i.id === invId);
          if (!inv) return fail("החשבונית לא נמצאה", 404);
          const data = await store().get(invKey(y, invId), { type: "arrayBuffer" });
          if (!data) return fail("הקובץ לא נמצא", 404);
          return new Response(data, { headers: { "content-type": inv.mime, "cache-control": "private, no-store" } });
        }
        if (m === "POST" && !invId) {
          const buf = Buffer.from(String(body.file || ""), "base64");
          if (!buf.length) return fail("לא התקבל קובץ");
          if (buf.length > MAX_FILE) return fail("הקובץ גדול מדי (עד 4.4MB)");
          const mime = String(body.mime || "");
          if (!MIME_OK.includes(mime)) return fail("סוג קובץ לא נתמך – PDF או תמונה בלבד");
          const id = newId();
          await store().set(invKey(y, id), new Blob([buf], { type: mime }));
          const inv: any = { id, fileName: String(body.fileName || "invoice").slice(0, 200), mime, size: buf.length, supplier: null, invoiceNo: null, date: null, amount: null, detail: null, notes: null,
            ...cleanInvMeta(body.meta || {}), expenseId: null, uploadedAt: stamp.updatedAt, uploadedBy: who, sentAt: null };
          let exBefore: any = null;
          const r = await mutateYear(y, (doc) => {
            doc.invoices = doc.invoices || [];
            doc.invoices.push(inv);
            if (body.apply?.expenseId) exBefore = { ...(doc.expenses.find((x: any) => x.id === body.apply.expenseId) || {}) };
            return applyInvoice(doc, inv, body.apply, stamp);
          }, who);
          if (r.error) { await store().delete(invKey(y, id)); return fail(r.error, r.status); }
          const ex = inv.expenseId ? r.doc.expenses.find((x: any) => x.id === inv.expenseId) : null;
          log({ action: "invoice.add", year: y, text: `העלאת חשבונית ${invSummary(inv)}${ex ? ` ושיוך להוצאה "${rowSummary(ex)}"` : ""}`, changes: exBefore && !body.apply?.linkOnly ? diffRows(exBefore, ex) : undefined, meta: { invoiceId: id } });
          return json({ doc: r.doc, invoice: inv });
        }
        if (m === "PUT" && invId) {
          let invBefore: any = null, invAfter: any = null, exBefore: any = null;
          const r = await mutateYear(y, (doc) => {
            const inv = (doc.invoices || []).find((i: any) => i.id === invId);
            if (!inv) return "החשבונית לא נמצאה";
            invBefore = { supplier: inv.supplier, invoiceNo: inv.invoiceNo, date: inv.date, amount: inv.amount, notes: inv.notes, expenseId: inv.expenseId };
            Object.assign(inv, cleanInvMeta(body.meta || {}));
            if (body.unlink) inv.expenseId = null;
            if (body.apply?.expenseId) exBefore = { ...(doc.expenses.find((x: any) => x.id === body.apply.expenseId) || {}) };
            const e = applyInvoice(doc, inv, body.apply, stamp);
            invAfter = { supplier: inv.supplier, invoiceNo: inv.invoiceNo, date: inv.date, amount: inv.amount, notes: inv.notes, expenseId: inv.expenseId };
            return e;
          }, who);
          if (r.error) return fail(r.error, r.status);
          const ex = invAfter.expenseId ? r.doc.expenses.find((x: any) => x.id === invAfter.expenseId) : null;
          log({ action: "invoice.update", year: y, text: `עדכון חשבונית ${invSummary(invAfter)}${body.unlink ? " – ביטול שיוך" : ex && invBefore.expenseId !== invAfter.expenseId ? ` – שיוך להוצאה "${rowSummary(ex)}"` : ""}`,
            changes: [...diffRows({ ...invBefore, expenseId: undefined }, { ...invAfter, expenseId: undefined }), ...(exBefore ? diffRows(exBefore, ex) : [])], meta: { invoiceId: invId } });
          return json({ doc: r.doc });
        }
        if (m === "DELETE" && invId) {
          let gone: any = null;
          const r = await mutateYear(y, (doc) => {
            gone = (doc.invoices || []).find((i: any) => i.id === invId);
            if (!gone) return "החשבונית לא נמצאה";
            doc.invoices = doc.invoices.filter((i: any) => i.id !== invId);
          }, who);
          if (r.error) return fail(r.error, r.status);
          await store().delete(invKey(y, invId));
          log({ action: "invoice.delete", year: y, text: `מחיקת חשבונית ${invSummary(gone)} (${gone.fileName})` });
          return json({ doc: r.doc });
        }
      }

      if (parts[2] === "shares") {
        if (m === "GET") {
          const { blobs } = await store().list({ prefix: "share/" });
          const list = [];
          for (const b of blobs) {
            const sh: any = await store().get(b.key, { type: "json" });
            if (sh && sh.year === y) list.push({ token: b.key.slice(6), ...sh });
          }
          list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          return json({ shares: list });
        }
        if (m === "POST") {
          const ids: string[] = Array.isArray(body.invoiceIds) ? body.invoiceIds.map(String) : [];
          const cur = await readYear(y);
          const known = new Set((cur?.doc.invoices || []).map((i: any) => i.id));
          const invoiceIds = ids.filter((i) => known.has(i));
          if (!invoiceIds.length && !body.report) return fail("לא נבחרו חשבוניות");
          const token = randomBytes(24).toString("base64url");
          const days = Math.min(90, Math.max(1, Number(body.days) || 30));
          const hasReport = typeof body.report === "string" && body.report.length > 0;
          if (hasReport) {
            const rb = Buffer.from(body.report, "base64");
            if (rb.length > MAX_FILE) return fail("הדוח גדול מדי");
            await store().set(shareReportKey(token), new Blob([rb]));
          }
          const sh = { year: y, invoiceIds, title: String(body.title || `חשבוניות ${y}`).slice(0, 200), note: String(body.note || "").slice(0, 2000),
            createdAt: new Date().toISOString(), expires: new Date(Date.now() + days * 864e5).toISOString(), createdBy: who, hasReport, reportName: String(body.reportName || `ITCB_Budget_${y}.xlsx`).slice(0, 200) };
          await store().setJSON(shareKey(token), sh);
          const r = await mutateYear(y, (doc) => {
            for (const inv of doc.invoices || []) if (invoiceIds.includes(inv.id)) inv.sentAt = sh.createdAt;
          }, who);
          log({ action: "share.create", year: y, text: `שליחה לרואה חשבון: ${invoiceIds.length} חשבוניות${hasReport ? " + דוח" : ""} – "${sh.title}" (בתוקף ${days} ימים)` });
          return json({ token, share: sh, doc: r.doc });
        }
        if (m === "DELETE" && parts[3]) {
          await store().delete(shareKey(parts[3]));
          await store().delete(shareReportKey(parts[3]));
          log({ action: "share.delete", year: y, text: "ביטול קישור ששותף עם רואה החשבון" });
          return json({ ok: true });
        }
      }

      const kind = parts[2] as Kind;
      if (KINDS.includes(kind)) {
        const id = parts[3];
        const stamp = { updatedAt: new Date().toISOString(), updatedBy: who };
        if (m === "POST" && !id) {
          const rows = Array.isArray(body.rows) ? body.rows : [body.row];
          const added: any[] = [];
          const r = await mutateYear(y, (doc) => { added.length = 0; for (const row of rows) { const n = { ...cleanRow(row), id: newId(), ...stamp }; doc[kind].push(n); added.push(n); syncOptions(doc, kind, n); } }, who);
          if (r.error) return fail(r.error, r.status);
          if (added.length === 1) log({ action: "row.add", year: y, kind, text: `הוספת ${KL[kind]}: ${rowSummary(added[0])}`, meta: { rowId: added[0].id } });
          else log({ action: "row.add", year: y, kind, text: `הוספת ${added.length} שורות ${kind === "income" ? "הכנסות" : "הוצאות"} (ייבוא)` });
          return json({ doc: r.doc });
        }
        if (m === "PUT" && id) {
          let before: any = null, after: any = null;
          const r = await mutateYear(y, (doc) => {
            const i = doc[kind].findIndex((x: any) => x.id === id);
            if (i < 0) return "השורה לא נמצאה (אולי נמחקה)";
            before = doc[kind][i];
            after = doc[kind][i] = { ...cleanRow(body.row), id, ...stamp };
            syncOptions(doc, kind, after);
          }, who);
          if (r.error) return fail(r.error, r.status);
          const ch = diffRows(before, after);
          if (ch.length) log({ action: "row.update", year: y, kind, text: `עריכת ${KL[kind]}: ${rowSummary(after)}`, changes: ch, meta: { rowId: id } });
          return json({ doc: r.doc });
        }
        if (m === "DELETE" && id) {
          let gone: any = null;
          const r = await mutateYear(y, (doc) => {
            gone = doc[kind].find((x: any) => x.id === id);
            if (!gone) return "השורה לא נמצאה";
            doc[kind] = doc[kind].filter((x: any) => x.id !== id);
          }, who);
          if (r.error) return fail(r.error, r.status);
          log({ action: "row.delete", year: y, kind, text: `מחיקת ${KL[kind]}: ${rowSummary(gone)}`, changes: diffRows(gone, {}), meta: { rowId: id } });
          return json({ doc: r.doc });
        }
      }
    }
    return fail("נתיב לא קיים", 404);
  } catch (e: any) {
    console.error(e);
    return fail("שגיאת שרת: " + (e?.message || e), 500);
  }
}

export const config: Config = { path: "/api/*" };
