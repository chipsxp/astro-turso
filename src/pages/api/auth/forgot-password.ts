import type { APIRoute } from "astro";
import crypto from "node:crypto";
import { db } from "../../../lib/db";
import { json } from "../../../lib/api-response";
import {
  isEmailConfigured,
  sendTransactionalEmail,
} from "../../../lib/email";
import { createRateLimiter, getClientIp } from "../../../lib/rate-limit";

const forgotPasswordLimiter = createRateLimiter({
  limit: 5,
  windowMs: 60 * 60 * 1000,
});

function isValidEmail(value: string): boolean {
  return value.includes("@") && value.includes(".") && value.length >= 5;
}

function resolveSiteUrl(request: Request): string {
  const configured = (
    process.env.SITE_URL ??
    (import.meta.env.SITE_URL as string | undefined)
  )?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }

  const url = new URL(request.url);
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim();
  if (forwardedProto === "https" && url.protocol === "http:") {
    url.protocol = "https:";
  }
  return url.origin.replace(/\/+$/, "");
}

export const POST: APIRoute = async ({ request }) => {
  const ip = getClientIp(request);

  if (forgotPasswordLimiter.limited(ip)) {
    return json({ error: "Too many attempts. Try again in 1 hour." }, 429);
  }
  forgotPasswordLimiter.record(ip);

  let email: string;
  try {
    const body = await request.json();
    email = String(body.email ?? "").trim();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  if (!email || !isValidEmail(email)) {
    return json({ error: "A valid email is required" }, 400);
  }

  if (!isEmailConfigured()) {
    console.error(
      "[forgot-password] Email service is not configured (missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_EMAIL_API_TOKEN).",
    );
    return json(
      {
        error:
          "Email service is temporarily unavailable. Please contact support@happyfeelingprints.com.",
      },
      503,
    );
  }

  try {
    const userResult = await db.execute<{ id: number; email: string }>(
      "SELECT id, email FROM users WHERE LOWER(email) = LOWER(?)",
      [email],
    );
    const user = userResult.rows[0];

    if (!user) {
      // Don't leak whether the email exists or not
      return json(
        { message: "If that email exists, a reset link has been sent." },
        200,
      );
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1 hour

    await db.execute(
      "INSERT INTO password_resets (user_id, token, expires_at) VALUES (?, ?, ?)",
      [Number(user.id), token, expiresAt],
    );

    const siteUrl = resolveSiteUrl(request);
    const resetLink = `${siteUrl}/reset-password?token=${token}`;
    const recipientEmail = String(user.email);

    const emailResult = await sendTransactionalEmail({
      to: recipientEmail,
      subject: "Password Reset Request — Happy Feeling Prints",
      text: [
        "You requested a password reset for your Happy Feeling Prints account.",
        "",
        "Click the link below to choose a new password:",
        resetLink,
        "",
        "If you did not request this, please ignore this email. This link will expire in 1 hour.",
      ].join("\n"),
      html: [
        "<p>You requested a password reset for your <strong>Happy Feeling Prints</strong> account.</p>",
        `<p><a href="${resetLink}">Reset your password</a></p>`,
        `<p style="word-break:break-all;font-size:12px;color:#666;">${resetLink}</p>`,
        "<p>If you did not request this, please ignore this email. This link will expire in 1 hour.</p>",
      ].join(""),
    });

    if (!emailResult.ok) {
      console.error(
        "[forgot-password] Failed to send email:",
        emailResult.status,
        emailResult.detail,
      );
      await db
        .execute("DELETE FROM password_resets WHERE token = ?", [token])
        .catch(() => {});
      return json({ error: "Failed to send email" }, 500);
    }

    return json(
      { message: "If that email exists, a reset link has been sent." },
      200,
    );
  } catch (err) {
    console.error("[forgot-password] Error:", err);
    return json({ error: "An internal error occurred" }, 500);
  }
};

export const GET: APIRoute = () => json({ error: "Method not allowed" }, 405);
