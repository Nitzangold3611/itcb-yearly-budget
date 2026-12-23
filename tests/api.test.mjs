// API tests for "forgot password" – run against the real function with an in-memory store.
// node tests/support/build.mjs && node --test tests/api.test.mjs
import { TEST_ENV, OUTBOX, MAIL } from "./support/env.mjs";
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { __reset, getStore } from "./support/blobs-mock.mjs";

const { default: api } = await import("./.build/api.mjs");
async function call(method, path, body, token) {
  const r = await api(new Request("http://x/api/" + path, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), {});
  return { status: r.status, data: await r.json() };
}
const ADMIN = { email: "admin@test.local", password: "AdminPass123" };
const login = async (email, password) => (await call("POST", "login", { email, password })).data.token;
async function setup() {
  await call("POST", "setup", { name: "מנהל", ...ADMIN });
  return login(ADMIN.email, ADMIN.password);
}
async function addUser(admin, email) {
  await call("POST", "users", { email, name: email.split("@")[0], password: "TempPass123", role: "viewer" }, admin);
  const t = await login(email, "TempPass123");
  await call("POST", "password", { password: "OwnPass999" }, t);
}
const forgot = (email) => call("POST", "forgot", { email });
const tokenFrom = (m) => /#reset=([\w-]+)/.exec(m.html)[1];
const noMail = async (fn) => { const k = TEST_ENV.RESEND_API_KEY; delete TEST_ENV.RESEND_API_KEY; try { await fn(); } finally { TEST_ENV.RESEND_API_KEY = k; } };

beforeEach(() => { __reset(); OUTBOX.length = 0; MAIL.fail = false; });

describe("v1.5: שכחתי סיסמה", () => {
  test("מייל רשום מקבל קישור אחד, מהשולח המוגדר", async () => {
    await setup();
    const r = await forgot(" Admin@Test.local");
    assert.deepEqual(r.data, { ok: true, via: "email" });
    assert.equal(OUTBOX.length, 1);
    assert.deepEqual(OUTBOX[0].to, [ADMIN.email]);
    assert.equal(OUTBOX[0].from, TEST_ENV.MAIL_FROM);
    assert.match(OUTBOX[0].subject, /התקציב/);
    assert.ok(tokenFrom(OUTBOX[0]).length >= 40);
  });
  test("מייל לא רשום – אותה תשובה, בלי מייל; מייל לא תקין נדחה", async () => {
    await setup();
    assert.deepEqual((await forgot("nobody@test.local")).data, { ok: true, via: "email" });
    assert.equal(OUTBOX.length, 0);
    assert.equal((await forgot("nope")).status, 400);
  });
  test("הגבלת קצב לדקה", async () => {
    await setup();
    await forgot(ADMIN.email); await forgot(ADMIN.email);
    assert.equal(OUTBOX.length, 1);
  });
  test("איפוס: סיסמה חדשה עובדת, ישנה לא, הקישור חד־פעמי והחיבור הקודם מתנתק", async () => {
    const old = await setup();
    await forgot(ADMIN.email);
    const token = tokenFrom(OUTBOX[0]);
    const r = await call("POST", "reset", { token, password: "BrandNew123" });
    assert.equal(r.status, 200); assert.equal(r.data.email, ADMIN.email);
    assert.equal((await call("POST", "login", ADMIN)).status, 401);
    assert.ok(await login(ADMIN.email, "BrandNew123"));
    assert.equal((await call("GET", "me", null, old)).status, 401, "old session ended");
    assert.equal((await call("POST", "reset", { token, password: "Another123" })).status, 400);
  });
  test("קישור שפג תוקפו, טוקן מזויף וסיסמה קצרה נדחים", async () => {
    await setup();
    await forgot(ADMIN.email);
    const token = tokenFrom(OUTBOX[0]);
    assert.equal((await call("POST", "reset", { token, password: "short" })).status, 400);
    assert.equal((await call("POST", "reset", { token: "x".repeat(43), password: "BrandNew123" })).status, 400);
    const st = getStore();
    const resets = await st.get("resets", { type: "json" });
    for (const k of Object.keys(resets)) resets[k].exp = Date.now() - 1;
    await st.setJSON("resets", resets);
    assert.ok(!JSON.stringify(resets).includes(token), "token stored hashed only");
    assert.equal((await call("POST", "reset", { token, password: "BrandNew123" })).status, 400);
  });
  test("כשל בשירות המייל – 502, בלי השהיה לבקשה הבאה", async () => {
    await setup();
    MAIL.fail = true;
    assert.equal((await forgot(ADMIN.email)).status, 502);
    MAIL.fail = false;
    await forgot(ADMIN.email);
    assert.equal(OUTBOX.length, 1);
  });
  test("ברירת מחדל בלי Resend: הבקשה מגיעה למנהל, האיפוס ע״י מנהל מנקה אותה", async () => {
    const admin = await setup();
    await addUser(admin, "q@test.local");
    await noMail(async () => {
      assert.deepEqual((await forgot("q@test.local")).data, { ok: true, via: "admin" });
      assert.deepEqual((await forgot("nobody@test.local")).data, { ok: true, via: "admin" });
    });
    assert.equal(OUTBOX.length, 0);
    assert.equal((await call("GET", "me", null, admin)).data.resetRequests, 1);
    const q = (await call("GET", "users", null, admin)).data.users.find((u) => u.email === "q@test.local");
    assert.ok(q.resetRequestedAt);
    const viewer = await login("q@test.local", "OwnPass999");
    assert.equal((await call("GET", "me", null, viewer)).data.resetRequests, 0);
    await call("PUT", "users/q@test.local", { password: "TempAgain123" }, admin);
    assert.equal((await call("GET", "me", null, admin)).data.resetRequests, 0);
    const log = (await call("GET", "log", null, admin)).data.entries;
    assert.ok(log.some((e) => e.action === "password.request"));
  });
  test("שדות פנימיים לא נחשפים ברשימת המשתמשים", async () => {
    const admin = await setup();
    await forgot(ADMIN.email);
    const users = (await call("GET", "users", null, admin)).data.users;
    assert.ok(users.every((u) => !("hash" in u) && !("salt" in u) && !("resetSentAt" in u)));
  });
});
