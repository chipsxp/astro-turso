/**
 * Transactional email helper powered by Cloudflare Email Sending REST API.
 * Endpoint: POST https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send
 *
 * Always resolves process.env first at SSR runtime before falling back to import.meta.env,
 * so credential or sender updates in Railway / Node runtime take effect without rebuilding.
 */

export interface SendEmailOptions {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  from?: string;
}

export type SendEmailResult =
  | { ok: true; messageId?: string }
  | { ok: false; status: number; detail: string };

interface CloudflareEmailApiResponse {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: {
    message_id?: string;
    permanent_bounces?: string[];
    suppressed_recipients?: string[];
  } | null;
}

function readEnv(key: string): string | undefined {
  const runtimeVal =
    typeof process !== "undefined" ? process.env[key] : undefined;
  const buildVal = (import.meta.env as Record<string, string | undefined>)[key];
  const resolved = (runtimeVal ?? buildVal)?.trim();
  return resolved ? resolved : undefined;
}

export function resolveContactFromEmail(): string {
  return readEnv("CONTACT_FROM_EMAIL") ?? "no-reply@happyfeelingprints.com";
}

export function resolveContactToEmail(): string {
  return readEnv("CONTACT_TO_EMAIL") ?? "support@happyfeelingprints.com";
}

export function isEmailConfigured(): boolean {
  return Boolean(
    readEnv("CLOUDFLARE_ACCOUNT_ID") && readEnv("CLOUDFLARE_EMAIL_API_TOKEN"),
  );
}

export async function sendTransactionalEmail(
  options: SendEmailOptions,
): Promise<SendEmailResult> {
  const accountId = readEnv("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = readEnv("CLOUDFLARE_EMAIL_API_TOKEN");

  if (!accountId || !apiToken) {
    return {
      ok: false,
      status: 503,
      detail:
        "CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_EMAIL_API_TOKEN is not configured",
    };
  }

  const from = options.from?.trim() || resolveContactFromEmail();
  const payload: Record<string, unknown> = {
    from,
    to: options.to,
    subject: options.subject,
    text: options.text,
  };

  if (options.html) {
    payload.html = options.html;
  }
  if (options.replyTo) {
    payload.reply_to = options.replyTo;
  }

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    );

    const rawText = await response.text();
    let parsed: CloudflareEmailApiResponse | null = null;
    try {
      parsed = JSON.parse(rawText) as CloudflareEmailApiResponse;
    } catch {
      parsed = null;
    }

    if (!response.ok || parsed?.success === false) {
      return {
        ok: false,
        status: response.ok ? 502 : response.status,
        detail: rawText,
      };
    }

    const bounced = parsed?.result?.permanent_bounces ?? [];
    const suppressed = parsed?.result?.suppressed_recipients ?? [];
    if (bounced.length > 0 || suppressed.length > 0) {
      return {
        ok: false,
        status: 502,
        detail: `Recipient rejected (bounced=${bounced.join(",")}; suppressed=${suppressed.join(",")})`,
      };
    }

    return {
      ok: true,
      messageId: parsed?.result?.message_id,
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
