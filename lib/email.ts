// Email through Resend (https://resend.com), no extra npm package.
//
// .env:
//   RESEND_API_KEY   Resend dashboard > API keys
//   EMAIL_FROM       e.g. "Denula International <bookings@your-domain.lk>"
//                    (the domain must be verified in Resend)
//
// Throws unless the provider accepted the message, so a notification is only
// ever recorded as SENT when that is true.
export async function sendEmail(to: string, subject: string, body: string) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) {
    throw new Error("Email is not set up (RESEND_API_KEY and EMAIL_FROM are missing)");
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text: body }),
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.id) {
    throw new Error(`Email provider error ${response.status}: ${result.message ?? "unknown"}`);
  }
}
