// End-to-end test of Google sign-in, account linking, appointments, the
// calendar copy and member card points / gifts, against a built API and a stand-in for Google.
//
//   npm run build
//   TEST_DATABASE_URL=postgresql://user@localhost:5432/some_test_db npm run test:google
//
// Only accepts a database on this computer: it creates test records.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import bcrypt from "bcryptjs";
import pg from "pg";
import { CALENDAR_ID, CLIENT_ID, CLIENT_SECRET, REDIRECT_URI, SERVICE_EMAIL, startMock } from "./google-mock-server.mjs";

const DB = process.env.TEST_DATABASE_URL;
if (!DB || !["localhost", "127.0.0.1"].includes(new URL(DB).hostname)) {
  console.error("Set TEST_DATABASE_URL to a test database on this computer.");
  process.exit(2);
}
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN = Date.now().toString(36);
const [MOCK, PORT, BROKEN_PORT] = [3299, 3290, 3291];
const BASE = `http://127.0.0.1:${PORT}`;
const SITE = "http://localhost:3000";
const CRON_SECRET = randomBytes(16).toString("hex");
const PASSWORD = "Test-password-123";

let passed = 0;
let failed = 0;
function check(name, condition, extra) {
  condition ? passed++ : failed++;
  console.log(`  ${condition ? "✓" : "✗"} ${name}${condition ? "" : ` ${JSON.stringify(extra) ?? ""}`}`);
}

let ips = 0;
// a browser: own cookies, own IP address
function browser(base = BASE) {
  const jar = new Map();
  const ip = `10.${process.pid % 250}.${Date.now() % 250}.${++ips}`;
  async function call(method, url, json, headers = {}) {
    const response = await fetch(base + url, {
      method,
      redirect: "manual",
      headers: { "x-forwarded-for": ip, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(json ? { "content-type": "application/json" } : {}), ...headers },
      body: json ? JSON.stringify(json) : undefined,
    });
    const set = response.headers.getSetCookie();
    for (const line of set) {
      const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
      value && !/max-age=0/i.test(line) && !/1970/.test(line) ? jar.set(name, value) : jar.delete(name);
    }
    const text = await response.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: response.status, data, location: response.headers.get("location"), set, headers: response.headers };
  }
  return { jar, get: (u, h) => call("GET", u, undefined, h), post: (u, j = {}) => call("POST", u, j), put: (u, j) => call("PUT", u, j) };
}

const until = async (test) => {
  for (let i = 0; i < 60; i++) {
    const value = await test();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
};

const mock = await startMock(MOCK);
const db = new pg.Pool({ connectionString: DB });
const one = async (sql, ...args) => (await db.query(sql, args)).rows[0];
const servers = [];

async function startApi(port, extra) {
  const child = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(port)], {
    cwd: root,
    env: {
      ...process.env,
      NODE_OPTIONS: `--import ${pathToFileURL(path.join(root, "tests/google-mock-preload.mjs"))}`,
      GOOGLE_MOCK_PORT: String(MOCK),
      DATABASE_URL: DB,
      JOSE_SECRET: "test-only-secret-test-only-secret-1234",
      WEBSITE_URL: SITE,
      ADMIN_URL: "http://localhost:3201",
      GOOGLE_CLIENT_ID: CLIENT_ID,
      GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
      GOOGLE_REDIRECT_URI: REDIRECT_URI,
      GOOGLE_CALENDAR_ID: CALENDAR_ID,
      GOOGLE_SERVICE_ACCOUNT_EMAIL: SERVICE_EMAIL,
      // pasted without its BEGIN / END lines, as happens in practice
      GOOGLE_PRIVATE_KEY: mock.privateKey.replace(/-----[^-]+-----/g, "").replace(/\n/g, "\\n"),
      RESEND_API_KEY: "test",
      EMAIL_FROM: "test@test.local",
      SMS_ENABLED: "false",
      OFFICE_ALERT_PHONE: "",
      CRON_SECRET,
      ...extra,
    },
  });
  child.log = "";
  child.stdout.on("data", (d) => (child.log += d));
  child.stderr.on("data", (d) => (child.log += d));
  servers.push(child);
  const up = await until(() => fetch(`http://127.0.0.1:${port}/api/auth/me`).then(() => true, () => false));
  if (!up) throw new Error(`API did not start: ${child.log}`);
  return child;
}

// The whole sign-in as a browser does it; returns the callback's answer
async function google(visitor, profile, next = "/account") {
  const start = await visitor.get(`/api/auth/google?next=${encodeURIComponent(next)}`);
  const state = new URL(start.location).searchParams.get("state");
  const code = randomBytes(8).toString("hex");
  mock.codes.set(code, { email_verified: true, given_name: "Nimal", family_name: "Perera", picture: "https://lh3.googleusercontent.com/a/x", ...profile });
  return visitor.get(`/api/auth/google/callback?code=${code}&state=${state}`);
}
const gmail = (name) => `${name}.${RUN}@gmail.com`;
const sub = (name) => `sub-${name}-${RUN}`;
const loggedIn = (r) => r.set.some((c) => c.startsWith("denula-login-token=") && /httponly/i.test(c) && /secure/i.test(c) && /samesite=lax/i.test(c));

async function signIn() {
  console.log("Google sign-in");
  const a = browser();
  let r = await a.get("/api/auth/google?next=/appointments");
  const url = new URL(r.location);
  check("start goes to Google with our client, callback and a state", url.host == "accounts.google.com" && url.searchParams.get("redirect_uri") == REDIRECT_URI && url.searchParams.get("client_id") == CLIENT_ID && url.searchParams.get("state").length >= 32);
  check("no secret in the address", !r.location.includes(CLIENT_SECRET));

  r = await google(a, { sub: sub("new"), email: gmail("new") }, "/appointments?division=GEMS");
  check("new customer is registered, signed in and sent back", r.location == `${SITE}/appointments?division=GEMS` && loggedIn(r), r);
  r = await a.get("/api/auth/me");
  check("profile has name, email, photo and a customer record", r.data.user?.email == gmail("new") && r.data.user.firstName == "Nimal" && r.data.user.photoUrl?.startsWith("https://lh3") && r.data.user.googleLinked && r.data.customer?.email == gmail("new"), r.data);
  check("no password or Google id is returned", !JSON.stringify(r.data).match(/password|"googleId"/i));
  const again = browser();
  r = await google(again, { sub: sub("new"), email: gmail("renamed") });
  const count = await one(`select count(*)::int n from "User" where "googleId"=$1`, sub("new"));
  check("second sign-in finds the same account, even with a new email", loggedIn(r) && count.n == 1, r);
  r = await google(browser(), { sub: sub("impostor"), email: gmail("new") });
  check("another Google account with that email is refused", r.location.includes("google_other_account") && !loggedIn(r), r);

  await a.post("/api/auth/logout");
  r = await a.get("/api/auth/me");
  check("logout ends the session", r.status == 401);

  for (const next of ["//evil.com", "https://evil.com", "/\\evil.com"]) {
    r = await google(browser(), { sub: sub("new"), email: gmail("new") }, next);
    check(`next=${next} stays on our site`, r.location == `${SITE}/account`, r.location);
  }

  console.log("Google sign-in: attacks and failures");
  const b = browser();
  const attempt = async (name, profile, expected) => {
    r = await google(browser(), { sub: sub("bad"), email: gmail("bad"), ...profile });
    check(name, r.location.includes(expected) && !loggedIn(r), r);
  };
  await attempt("unverified email is refused", { email_verified: false }, "google_email");
  await attempt("wrong signature is refused", { badSignature: true }, "google_failed");
  await attempt("token for another app is refused", { audience: "other-app" }, "google_failed");
  check("none of those made an account", (await one(`select count(*)::int n from "User" where email=$1`, gmail("bad"))).n == 0);
  await b.get("/api/auth/google");
  mock.codes.set("c1", { sub: sub("bad"), email: gmail("bad"), email_verified: true });
  r = await b.get("/api/auth/google/callback?code=c1&state=wrong");
  check("wrong state is refused", r.location.includes("google_failed") && !loggedIn(r));
  r = await browser().get("/api/auth/google/callback?code=c1&state=x");
  check("callback without our state cookie is refused", r.location.includes("google_failed"));
  r = await b.get("/api/auth/google/callback?error=access_denied");
  check("pressing Cancel at Google is handled", r.location.includes("google_cancelled"));
}

async function linking() {
  console.log("Linking an existing password account");
  const email = gmail("owner");
  const attacker = browser();
  await attacker.post("/api/auth/register", { email, firstName: "Old", lastName: "Account", password: PASSWORD });
  await attacker.post("/api/auth/login", { email, password: PASSWORD });

  const owner = browser();
  let r = await google(owner, { sub: sub("owner"), email });
  check("matching email alone does not sign in", r.location == `${SITE}/login?link=google` && !loggedIn(r), r);
  check("the waiting link is not a login token", (await browser().get("/api/auth/me", { cookie: `denula-login-token=${owner.jar.get("google-link")}` })).status == 401);
  r = await owner.get("/api/auth/google/link");
  check("link page shows the account", r.data.data?.email == email && r.data.data.canReplacePassword === true, r.data);
  r = await owner.post("/api/auth/google/link", { password: "wrong" });
  check("wrong password does not link", r.status == 401 && !loggedIn(r));
  await new Promise((resolve) => setTimeout(resolve, 1100)); // tokens count whole seconds
  r = await owner.post("/api/auth/google/link", { replacePassword: true });
  check("Google's proof can take the account over", r.status == 200 && loggedIn(r) && r.data.next == "/account", r);
  check("that ends every older session", (await attacker.get("/api/auth/me")).status == 401 && (await owner.get("/api/auth/me")).status == 200);
  check("and the old password stops working", (await attacker.post("/api/auth/login", { email, password: PASSWORD })).status == 401);

  const second = `second.${RUN}@company.test`;
  const c = browser();
  await c.post("/api/auth/register", { email: second, firstName: "Second", lastName: "User", password: PASSWORD });
  await c.post("/api/auth/login", { email: second, password: PASSWORD });
  const g = browser();
  await google(g, { sub: sub("second"), email: second });
  r = await g.post("/api/auth/google/link", { replacePassword: true });
  check("take-over is refused when Google does not run the mailbox", r.status == 403, r.data);
  r = await g.post("/api/auth/google/link", { password: PASSWORD });
  check("the right password links and signs in", r.status == 200 && loggedIn(r), r);
  check("other sessions stay signed in", (await c.get("/api/auth/me")).status == 200);
  r = await google(browser(), { sub: sub("second"), email: second });
  check("next time Google alone is enough", loggedIn(r));
  check("no link without Google", (await browser().post("/api/auth/google/link", { password: PASSWORD })).status == 401);

  r = await google(browser(), { sub: sub("staff"), email: gmail("admin") });
  check("staff cannot use Google here", r.location.includes("google_staff") && !loggedIn(r), r);

  const slow = browser();
  let last;
  for (let i = 0; i < 11; i++) last = await slow.post("/api/auth/login", { email: gmail("limit"), password: "x" });
  check("11th wrong password is rate limited", last.status == 429, last);
}

// a working day about `ahead` days from now, in Sri Lanka
function workday(ahead) {
  const d = new Date(Date.now() + ahead * 86400000 + 19800000);
  if (d.getUTCDay() == 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const at = (day, time) => new Date(`${day}T${time}:00+05:30`).toISOString();
const eventOf = (id) => mock.events.get(id.replaceAll("-", ""));
const booking = (startAt, extra = {}) => ({ division: "TRAVEL", subject: "Visa advice", startAt, firstName: "Nimal", email: gmail("guest"), ...extra });

async function appointments(admin) {
  console.log("Appointments");
  const day = workday(10 + (Date.now() % 40)); // spread repeated runs out
  await db.query(`delete from "Appointment" where "startAt" between $1 and $2`, [at(day, "00:00"), at(day, "23:59")]);
  const slots = async (d = day) => (await browser().get(`/api/appointments/slots?division=TRAVEL&date=${d}`)).data.data?.slots;
  const c = browser();
  await google(c, { sub: sub("cust"), email: gmail("cust") });
  const other = browser();
  await google(other, { sub: sub("other"), email: gmail("other") });

  mock.events.set("holiday01", { id: "holiday01", status: "confirmed", start: { dateTime: at(day, "09:00") }, end: { dateTime: at(day, "10:00") } });
  let free = await slots();
  check("16 half-hour slots minus the 2 busy in Google Calendar", free?.length == 14 && !free.includes(at(day, "09:30")) && free.includes(at(day, "10:00")), free);
  let r = await c.post("/api/appointments", booking(at(day, "09:00"), { email: gmail("cust") }));
  check("a time busy in Google Calendar cannot be booked", r.status == 409, r.data);
  r = await c.post("/api/appointments", booking(at(day, "10:07"), { email: gmail("cust") }));
  check("a time that is not a slot cannot be booked", r.status == 409);

  r = await c.post("/api/appointments", booking(at(day, "10:00"), { email: gmail("cust") }));
  const id = r.data.data?.id;
  check("customer books: pending, email accepted", r.status == 201 && r.data.data.status == "REQUESTED" && r.data.data.emailSent === true, r.data);
  let event = await until(() => eventOf(id));
  check("calendar gets a tentative event at the right time", event?.status == "tentative" && event.start.dateTime == at(day, "10:00") && event.start.timeZone == "Asia/Colombo", event);
  check("the slot is gone", !(await slots()).includes(at(day, "10:00")));
  r = await c.get("/api/me/appointments");
  check("booking history shows it without internal fields", r.data.data?.[0]?.id == id && !JSON.stringify(r.data).match(/staffNotes|calendarError|googleEventId/), r.data);

  const crowd = await Promise.all(Array.from({ length: 12 }, (_, i) => browser().post("/api/appointments", booking(at(day, "11:00"), { email: gmail(`crowd${i}`) }))));
  const codes = crowd.map((x) => x.status).sort();
  check("12 people booking one slot at once: exactly one wins", codes[0] == 201 && codes.slice(1).every((s) => s == 409), codes);

  console.log("Who may do what");
  check("visitor cannot list, export or see calendar status", (await browser().get("/api/appointments")).status == 401 && (await browser().get("/api/appointments/export")).status == 401 && (await browser().get("/api/appointments/calendar")).status == 401);
  check("customer cannot approve, list, export or retry", (await c.put(`/api/appointments/${id}`, { status: "CONFIRMED" })).status == 403 && (await c.get("/api/appointments")).status == 403 && (await c.get("/api/appointments/export")).status == 403 && (await c.post("/api/appointments/calendar")).status == 403);
  check("another customer cannot see, move or cancel it", (await other.get(`/api/appointments/${id}`)).status == 404 && (await other.post(`/api/appointments/${id}/reschedule`, { startAt: at(day, "12:00") })).status == 404 && (await other.post(`/api/appointments/${id}/cancel`)).status == 404);
  await db.query(`update "Customer" set "userId"=null where email=$1`, [gmail("other")]);
  const victim = (await one(`select id from "Customer" where email=$1`, gmail("crowd0")))?.id ?? (await one(`select c.id from "Customer" c join "Appointment" a on a."customerId"=c.id where a."startAt"=$1`, at(day, "11:00"))).id;
  const victimEmail = (await one(`select email from "Customer" where id=$1`, victim)).email;
  await other.post("/api/appointments", booking(at(day, "16:00"), { email: victimEmail }));
  check("booking with someone's email does not hand over their record", (await one(`select "userId" from "Customer" where id=$1`, victim)).userId == null);

  console.log("Admin");
  r = await admin.put(`/api/appointments/${id}`, { status: "CONFIRMED" });
  check("admin approves: confirmed event, same id", r.status == 200 && r.data.data.calendarError == null && eventOf(id).status == "confirmed", r.data);
  check("approval email accepted by the provider", mock.emails.some((e) => e.to[0] == gmail("cust") && /confirmed/.test(e.subject)));
  r = await admin.put(`/api/appointments/${id}`, { startAt: at(day, "12:00"), durationMinutes: 60, subject: "New subject" });
  check("admin edits time and subject: event follows", r.status == 200 && eventOf(id).start.dateTime == at(day, "12:00") && eventOf(id).end.dateTime == at(day, "13:00") && eventOf(id).summary.includes("New subject"), r.data);
  r = await admin.put(`/api/appointments/${id}`, { startAt: at(day, "10:45") });
  check("admin cannot move it on top of another (partly overlapping)", r.status == 409, r.data);
  r = await c.post("/api/appointments", booking(at(day, "13:00"), { email: gmail("cust") }));
  const rejectId = r.data.data.id;
  await until(() => eventOf(rejectId));
  check("rejecting needs a reason", (await admin.put(`/api/appointments/${rejectId}`, { status: "REJECTED" })).status == 400);
  r = await admin.put(`/api/appointments/${rejectId}`, { status: "REJECTED", cancelReason: "Office closed" });
  check("admin rejects: event removed, slot free, customer told", r.status == 200 && eventOf(rejectId).status == "cancelled" && (await slots()).includes(at(day, "13:00")) && mock.emails.some((e) => /not accepted/.test(e.subject) && e.text.includes("Office closed")), r.data);
  check("a rejected request cannot be approved", (await admin.put(`/api/appointments/${rejectId}`, { status: "CONFIRMED" })).status == 400);
  r = await admin.get(`/api/appointments?from=${day}&to=${day}&status=REJECTED&pageSize=100`);
  check("filter by day and status", r.data.data?.length == 1 && r.data.data[0].id == rejectId, r.data);
  await c.post("/api/appointments", booking(at(day, "14:00"), { email: gmail("cust"), subject: "=HYPERLINK(1)" }));
  r = await admin.get(`/api/appointments/export?from=${day}&to=${day}`);
  check("CSV export: Sri Lanka time, formulas disarmed", r.status == 200 && r.headers.get("content-type").includes("text/csv") && r.data.includes(`${day} 12:00`) && r.data.includes(`"'=HYPERLINK`), String(r.data).slice(0, 400));
  const log = (await db.query(`select action from "AuditLog" where "entityId" in ($1,$2) or action='appointment.exported'`, [id, rejectId])).rows.map((x) => x.action);
  check("audit log has approval, move, edit, export", ["appointment.status_changed", "appointment.rescheduled", "appointment.updated", "appointment.exported"].every((x) => log.includes(x)), log);

  console.log("Customer changes");
  r = await c.post(`/api/appointments/${id}/reschedule`, { startAt: at(day, "11:00") });
  check("cannot move onto a taken slot", r.status == 409);
  r = await c.post(`/api/appointments/${id}/reschedule`, { startAt: at(day, "14:30") });
  check("customer moves it: pending again", r.status == 200 && r.data.data.status == "REQUESTED", r.data);
  check("event moves and is tentative again", await until(() => eventOf(id).status == "tentative" && eventOf(id).start.dateTime == at(day, "14:30")));
  r = await c.post(`/api/appointments/${id}/cancel`, { reason: "Travelling" });
  check("customer cancels: event removed, slot free", r.status == 200 && eventOf(id).status == "cancelled" && (await slots()).includes(at(day, "15:00")), r.data);
  check("a cancelled one cannot be moved", (await c.post(`/api/appointments/${id}/reschedule`, { startAt: at(day, "15:00") })).status == 400);

  console.log("Google and email failures");
  r = await admin.get("/api/appointments/calendar");
  check("calendar shows as connected", r.data.data?.connected === true, r.data);
  mock.accessRole = "reader";
  r = await admin.get("/api/appointments/calendar");
  check("a read-only calendar is reported", r.data.data.connected === false && /read-only/.test(r.data.data.error));
  mock.accessRole = "writer";
  mock.expireToken = true;
  r = await admin.get("/api/appointments/calendar");
  check("an expired access token is renewed", r.data.data.connected === true, r.data);

  mock.failCalendar = 500;
  mock.failEmail = true;
  r = await browser().post("/api/appointments", booking(at(day, "15:30"), { email: gmail("down") }));
  const downId = r.data.data?.id;
  check("Google and email down: booking still saved, email not claimed", r.status == 201 && r.data.data.emailSent === false, r.data);
  let row = await until(async () => { const x = await one(`select "calendarError","calendarAttempts" from "Appointment" where id=$1`, downId); return x.calendarError && x; });
  check("the failed sync is recorded", /500/.test(row?.calendarError) && row.calendarAttempts == 1, row);
  const note = await one(`select status, error from "Notification" where recipient=$1`, gmail("down"));
  check("the email is recorded as FAILED, not SENT", note.status == "FAILED" && /Domain not verified/.test(note.error), note);
  check("retry while still down answers 502", (await admin.post(`/api/appointments/${downId}/calendar`)).status == 502);
  mock.failCalendar = null;
  mock.failEmail = false;
  r = await admin.post("/api/appointments/calendar");
  row = await one(`select "calendarError","calendarAttempts","googleEventId" from "Appointment" where id=$1`, downId);
  check("Retry all repairs it", r.data.data?.synced >= 1 && row.calendarError == null && row.calendarAttempts == 0 && eventOf(downId)?.status == "tentative", { r: r.data, row });

  await Promise.all([1, 2, 3, 4].map(() => admin.post(`/api/appointments/${downId}/calendar`)));
  check("syncs at the same moment make one event", [...mock.events.values()].filter((e) => e.extendedProperties?.private?.appointmentId == downId).length == 1);

  console.log("Daily job");
  check("refused without the secret", (await browser().get("/api/cron/appointments")).status == 401 && (await browser().get("/api/cron/appointments", { authorization: "Bearer x" })).status == 401);
  const soon = new Date(Date.now() + 3600000 * 3);
  await db.query(`update "Appointment" set status='CONFIRMED', "startAt"=$2, "endAt"=$3 where id=$1`, [downId, soon, new Date(+soon + 1800000)]);
  const cron = () => browser().get("/api/cron/appointments", { authorization: `Bearer ${CRON_SECRET}` });
  await cron();
  await cron();
  check("reminder goes out exactly once", mock.emails.filter((e) => e.to[0] == gmail("down") && /Reminder/.test(e.subject)).length == 1);
}

async function membership(admin) {
  console.log("Member card");
  const c = browser();
  await google(c, { sub: sub("member"), email: gmail("member") });
  let r = await c.get("/api/me/membership");
  const card = r.data.data;
  check("new member: 0 points, three locked gifts", card?.pointsBalance == 0 && card.gifts.map((g) => `${g.level}${g.status}`).join() == "7500LOCKED,10000LOCKED,20000LOCKED", r.data);
  const buy = (amount, billNumber, note = "Air ticket") => admin.post(`/api/memberships/${card.id}/purchases`, { amount, billNumber, note });
  r = await buy(250, `A-${RUN}`);
  check("Rs. 250 earns 2 points (Rs. 100 = 1)", r.status == 201 && r.data.data.transaction.points == 2, r.data);
  check("the same bill counts once", (await buy(250, `a-${RUN}`)).status == 409);
  check("customer cannot add points or give gifts", (await c.post(`/api/memberships/${card.id}/purchases`, { amount: 1000, billNumber: "x", note: "xx" })).status == 403 && (await c.post(`/api/memberships/${card.id}/gifts`, { level: 7500, gift: "xx" })).status == 403);

  // two real payments on one order, confirmed at the same moment
  const customerId = (await one(`select "customerId" from "Membership" where id=$1`, card.id)).customerId;
  const orderId = (await one(`insert into "Order"(id,reference,division,"customerId",currency,total,"updatedAt") values (gen_random_uuid(),$1,'TRAVEL',$2,'LKR',1000000,now()) returning id`, `ORD-${RUN}`, customerId)).id;
  const pay = async (n, amount) => (await one(`insert into "Payment"(id,reference,"orderId","customerId",amount,currency,method,"updatedAt") values (gen_random_uuid(),$1,$2,$3,$4,'LKR','CASH',now()) returning id`, `PAY-${n}-${RUN}`, orderId, customerId, amount)).id;
  const ids = await Promise.all([pay(1, 100000), pay(2, 200000), pay(3, 300000)]);
  const paid = await Promise.all(ids.map((id) => admin.put(`/api/payments/${id}`, { status: "PAID" })));
  r = await c.get("/api/me/membership");
  check("three payments confirmed at once: every point counted", paid.every((p) => p.status == 200) && r.data.data.pointsBalance == 6002, { s: paid.map((p) => p.data.message), p: r.data.data.pointsBalance });
  check("a payment cannot be entered again as a bill", (await buy(100000, `PAY-1-${RUN}`)).status == 409);
  r = await admin.post(`/api/payments/${ids[0]}/refunds`, { amount: 50000, reason: "Part cancelled" });
  check("half refunded takes half its points back", r.status == 201 && (await c.get("/api/me/membership")).data.data.pointsBalance == 5502, r.data);
  check("gift not reached yet is refused", (await c.post("/api/me/membership/gifts", { level: 7500 })).status == 400 && (await admin.post(`/api/memberships/${card.id}/gifts`, { level: 7500, gift: "Tea" })).status == 400);

  await buy(200000, `B-${RUN}`, "Tour");
  r = await c.post("/api/me/membership/gifts", { level: 7500 });
  check("at 7,500 the customer can ask for the gift", r.status == 201, r.data);
  check("but not for the 10,000 one, or an unknown level", (await c.post("/api/me/membership/gifts", { level: 10000 })).status == 400 && (await c.post("/api/me/membership/gifts", { level: 1 })).status == 400);
  const given = await Promise.all([1, 2].map(() => admin.post(`/api/memberships/${card.id}/gifts`, { level: 7500, gift: "Tea gift box" })));
  check("staff give it once, even pressed twice", given.map((g) => g.status).sort().join() == "201,409", given.map((g) => g.status));
  await buy(1250000, `C-${RUN}`, "Tour");
  r = await c.get("/api/me/membership");
  check("20,000 points: gift list right, points not used up", r.data.data.pointsBalance == 20002 && r.data.data.gifts.map((g) => g.status).join() == "GIVEN,AVAILABLE,AVAILABLE" && r.data.data.gifts[0].gift == "Tea gift box", r.data.data.gifts);
}

async function wrongSettings(admin) {
  console.log("Wrong settings (second server)");
  const child = await startApi(BROKEN_PORT, { GOOGLE_CLIENT_SECRET: "wrong", GOOGLE_PRIVATE_KEY: "not-a-key" });
  const base = `http://127.0.0.1:${BROKEN_PORT}`;
  let r = await google(browser(base), { sub: sub("x"), email: gmail("x") });
  check("invalid OAuth credentials: clean error, no sign-in", r.location == `${SITE}/login?error=google_failed` && !loggedIn(r), r);
  const a = browser(base);
  for (const [k, v] of admin.jar) a.jar.set(k, v);
  r = await a.get("/api/appointments/calendar");
  check("invalid private key: clear message", /GOOGLE_PRIVATE_KEY is not a valid/.test(r.data.data?.error), r.data);
  r = await a.get(`/api/appointments/slots?division=GEMS&date=${workday(5)}`);
  check("slots still work from our own database", r.status == 200 && r.data.data.slots.length > 0);
  await until(() => child.log.includes("token exchange failed"));
  const logs = servers.map((s) => s.log).join("\n");
  check("no secret, key or token in the server logs", !logs.includes("not-a-key") && !logs.includes(CLIENT_SECRET) && !logs.includes("PRIVATE KEY-----") && !/token-\d/.test(logs) && !logs.includes("id_token"));
}

try {
  await db.query(
    `insert into "User"(id,email,"firstName","lastName",password,role,"updatedAt") values (gen_random_uuid(),$1,'Ada','Admin',$2,'ADMIN',now())`,
    [gmail("admin"), await bcrypt.hash(PASSWORD, 10)],
  );
  await startApi(PORT, {});
  const admin = browser();
  const r = await admin.post("/api/auth/login", { email: gmail("admin"), password: PASSWORD });
  check("admin signs in with a password", r.status == 200, r.data);
  await signIn();
  await Promise.all([linking(), appointments(admin), membership(admin)]);
  await wrongSettings(admin);
} catch (error) {
  failed++;
  console.error(error, servers.map((s) => s.log.slice(-1500)));
} finally {
  servers.forEach((s) => s.kill());
  mock.close();
  await db.end();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
