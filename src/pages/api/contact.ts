import type { APIRoute } from "astro";
import { json } from "../../lib/api-response";
import {
  isEmailConfigured,
  resolveContactToEmail,
  sendTransactionalEmail,
} from "../../lib/email";
import { createRateLimiter, getClientIp } from "../../lib/rate-limit";

// --- In-memory rate limiter: 5 contact submissions per IP per 60 minutes ---
const contactLimiter = createRateLimiter({
  limit: 5,
  windowMs: 60 * 60 * 1000,
});

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export const POST: APIRoute = async ({ request }) => {
  const ip = getClientIp(request);

  if (contactLimiter.limited(ip)) {
    return json({ error: "Too many submissions. Try again in 1 hour." }, 429);
  }

  contactLimiter.record(ip);

  let payload: Record<string, unknown>;

  try {
    payload = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const name = String(payload.name ?? "").trim();
  const email = String(payload.email ?? "").trim();
  const message = String(payload.message ?? "").trim();
  const website = String(payload.website ?? "").trim();

  if (website) {
    return json({ ok: true }, 200);
  }

  if (!name || !email || !message) {
    return json({ error: "name, email, and message are required" }, 400);
  }

  if (name.length > 100) {
    return json({ error: "Name is too long" }, 400);
  }

  if (!isValidEmail(email)) {
    return json({ error: "Please provide a valid email address" }, 400);
  }

  if (message.length < 10) {
    return json({ error: "Message must be at least 10 characters" }, 400);
  }

  if (message.length > 5000) {
    return json({ error: "Message is too long" }, 400);
  }

  if (!isEmailConfigured()) {
    return json(
      {
        error:
          "Email service is not configured yet. Please contact support@happyfeelingprints.com directly.",
      },
      503,
    );
  }

  const result = await sendTransactionalEmail({
    to: resolveContactToEmail(),
    replyTo: email,
    subject: `New Contact Form Message from ${name}`,
    text: [
      "New message from Contact Us form",
      "",
      `Name: ${name}`,
      `Email: ${email}`,
      "",
      "Message:",
      message,
    ].join("\n"),
  });

  if (!result.ok) {
    console.error("[contact] Failed to send email:", result.status, result.detail);
    return json({ error: "Unable to send message right now" }, 502);
  }

  return json({ ok: true }, 200);
};
