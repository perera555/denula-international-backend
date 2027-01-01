// Stand-in for Google sign-in, Google Calendar and the email provider.
// It checks what the real ones check: client secret, redirect address, the
// service account's signature, access tokens, event ids.
import { createServer } from "node:http";
import * as jose from "jose";

export const CLIENT_ID = "test-client";
export const CLIENT_SECRET = "test-secret";
export const REDIRECT_URI = "http://localhost:3000/api/auth/google/callback";
export const CALENDAR_ID = "test@group.calendar.google.com";
export const SERVICE_EMAIL = "service@test.iam.gserviceaccount.com";

export async function startMock(port) {
  const google = await jose.generateKeyPair("RS256", { extractable: true });
  const stranger = await jose.generateKeyPair("RS256", { extractable: true });
  const service = await jose.generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await jose.exportJWK(google.publicKey)), kid: "k1", alg: "RS256", use: "sig" };

  const mock = {
    port,
    privateKey: await jose.exportPKCS8(service.privateKey),
    codes: new Map(), // code -> profile
    events: new Map(),
    emails: [],
    failCalendar: null, // e.g. 500
    expireToken: false, // answer 401 once
    failEmail: false,
    accessRole: "writer",
    close: () => server.close(),
  };
  let token = "";
  let tokens = 0;

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://x");
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status == 204 ? undefined : JSON.stringify(body));
    };
    const fail = (status, message) => send(status, { error: { code: status, message } });

    if (url.pathname == "/www.googleapis.com/oauth2/v3/certs") return send(200, { keys: [jwk] });

    if (url.pathname == "/oauth2.googleapis.com/token") {
      const form = new URLSearchParams(raw);
      if (form.get("grant_type") == "authorization_code") {
        if (form.get("client_id") != CLIENT_ID || form.get("client_secret") != CLIENT_SECRET) return send(401, { error: "invalid_client" });
        const profile = mock.codes.get(form.get("code"));
        mock.codes.delete(form.get("code")); // one use only
        if (!profile || form.get("redirect_uri") != REDIRECT_URI) return send(400, { error: "invalid_grant" });
        const { badSignature, audience, ...claims } = profile;
        const idToken = await new jose.SignJWT(claims)
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer("https://accounts.google.com")
          .setAudience(audience ?? CLIENT_ID)
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(badSignature ? stranger.privateKey : google.privateKey);
        return send(200, { access_token: "x", id_token: idToken });
      }
      try {
        await jose.jwtVerify(form.get("assertion"), service.publicKey, { issuer: SERVICE_EMAIL, audience: "https://oauth2.googleapis.com/token" });
      } catch {
        return send(400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
      }
      token = `token-${++tokens}`;
      return send(200, { access_token: token, expires_in: 3600 });
    }

    if (url.pathname == "/api.resend.com/emails") {
      if (mock.failEmail) return send(422, { message: "Domain not verified" });
      mock.emails.push(JSON.parse(raw));
      return send(200, { id: String(mock.emails.length) });
    }

    const match = url.pathname.match(/^\/www\.googleapis\.com\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    if (!match) return fail(404, "Not Found");
    if (mock.expireToken) {
      mock.expireToken = false;
      token = "";
    }
    if (req.headers.authorization != `Bearer ${token}` || !token) return fail(401, "Invalid Credentials");
    if (mock.failCalendar) return fail(mock.failCalendar, "Backend Error");
    if (decodeURIComponent(match[1]) != CALENDAR_ID) return fail(404, "Not Found");

    const body = raw ? JSON.parse(raw) : {};
    const id = match[2];
    if (req.method == "GET") {
      const from = new Date(url.searchParams.get("timeMin") ?? 0);
      const to = new Date(url.searchParams.get("timeMax") ?? 8e15);
      const items = [...mock.events.values()].filter((e) => e.status != "cancelled" && new Date(e.start.dateTime) < to && new Date(e.end.dateTime) > from);
      return send(200, { accessRole: mock.accessRole, items });
    }
    if (req.method == "POST") {
      const newId = body.id ?? `random${mock.events.size}`;
      if (!/^[a-v0-9]{5,1024}$/.test(newId)) return fail(400, "Invalid resource id value.");
      if (mock.events.has(newId)) return fail(409, "The requested identifier already exists.");
      mock.events.set(newId, { ...body, id: newId, htmlLink: `https://calendar.google.com/event?eid=${newId}` });
      return send(200, mock.events.get(newId));
    }
    const event = mock.events.get(id);
    if (!event) return fail(404, "Not Found");
    if (req.method == "PATCH") {
      Object.assign(event, body);
      return send(200, event);
    }
    if (event.status == "cancelled") return fail(410, "Resource has been deleted");
    event.status = "cancelled";
    return send(204);
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return mock;
}
