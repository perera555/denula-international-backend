// Loaded into the API by tests/google-appointments.mjs (node --import): sends
// every call to Google and the email provider to the local stand-in instead.
const HOSTS = ["oauth2.googleapis.com", "www.googleapis.com", "api.resend.com"];
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input == "string" || input instanceof URL ? input : input.url);
  if (!HOSTS.includes(url.hostname)) {
    return realFetch(input, init);
  }
  return realFetch(`http://127.0.0.1:${process.env.GOOGLE_MOCK_PORT}/${url.hostname}${url.pathname}${url.search}`, init);
};
