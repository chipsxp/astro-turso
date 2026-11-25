import { SignJWT, jwtVerify } from "jose";
import { db } from "./db";

export interface ConnectedInstagramAccount {
  igUserId: string;
  igUsername: string;
  accessToken: string;
  expiresAt: number | null;
}

const JWT_SECRET_KEY = new TextEncoder().encode(
  (typeof process !== "undefined"
    ? process.env.JWT_SECRET
    : undefined) ?? import.meta.env.JWT_SECRET,
);

const TOKEN_REFRESH_THRESHOLD_SEC = 7 * 24 * 60 * 60; // refresh when < 7 days remain

export function getInstagramOAuthConfig(requestOrigin: string): {
  appId: string;
  appSecret: string;
  redirectUri: string;
} | null {
  const appId = (
    (typeof process !== "undefined"
      ? process.env.INSTAGRAM_APP_ID
      : undefined) ??
    import.meta.env.INSTAGRAM_APP_ID ??
    ""
  ).trim();
  const appSecret = (
    (typeof process !== "undefined"
      ? process.env.INSTAGRAM_APP_SECRET
      : undefined) ??
    import.meta.env.INSTAGRAM_APP_SECRET ??
    ""
  ).trim();
  const configuredRedirect = (
    (typeof process !== "undefined"
      ? process.env.INSTAGRAM_REDIRECT_URI
      : undefined) ??
    import.meta.env.INSTAGRAM_REDIRECT_URI ??
    ""
  ).trim();
  const siteUrl = (
    (typeof process !== "undefined" ? process.env.SITE_URL : undefined) ??
    requestOrigin
  )
    .trim()
    .replace(/\/+$/, "");

  const redirectUri =
    configuredRedirect || `${siteUrl}/api/auth/instagram/callback`;

  if (!appId || !appSecret) return null;
  return { appId, appSecret, redirectUri };
}

export function sanitizeReturnToPath(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== "string") return "/admin/dashboard";
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/admin/dashboard";
  }
  return trimmed;
}

/**
 * Sign a short-lived (10-minute) OAuth state token containing the user ID
 * and returnTo path so the cross-site callback from instagram.com can verify
 * the user securely even with SameSite=Strict auth cookies.
 */
export async function createInstagramOAuthState(
  userId: number,
  returnTo: string,
): Promise<string> {
  return new SignJWT({
    purpose: "ig_oauth",
    returnTo: sanitizeReturnToPath(returnTo),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(userId))
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(JWT_SECRET_KEY);
}

export async function verifyInstagramOAuthState(
  stateToken: string,
): Promise<{ userId: number; returnTo: string } | null> {
  try {
    const { payload } = await jwtVerify(stateToken, JWT_SECRET_KEY);
    if (payload.purpose !== "ig_oauth") return null;
    const userId = Number(payload.sub);
    if (!Number.isInteger(userId) || userId < 1) return null;
    const returnTo = sanitizeReturnToPath(
      typeof payload.returnTo === "string" ? payload.returnTo : null,
    );
    return { userId, returnTo };
  } catch {
    return null;
  }
}

/**
 * Look up the user's connected Instagram account from Turso.
 * Automatically refreshes the 60-day long-lived token if it is nearing expiry.
 */
export async function getInstagramAccountForUser(
  userId: number,
): Promise<ConnectedInstagramAccount | null> {
  if (!Number.isInteger(userId) || userId < 1) return null;

  try {
    const rs = await db.execute<{
      ig_user_id: string | null;
      ig_username: string | null;
      ig_access_token: string | null;
      ig_token_expires_at: number | null;
    }>(
      `SELECT ig_user_id, ig_username, ig_access_token, ig_token_expires_at
       FROM users WHERE id = ?`,
      [userId],
    );
    const row = rs.rows[0];
    if (!row || !row.ig_user_id || !row.ig_access_token) return null;

    const igUserId = String(row.ig_user_id).trim();
    const igUsername = String(row.ig_username ?? "instagram").trim();
    let accessToken = String(row.ig_access_token).trim();
    let expiresAt =
      row.ig_token_expires_at != null ? Number(row.ig_token_expires_at) : null;

    if (!igUserId || !accessToken) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (expiresAt != null && expiresAt <= nowSec) {
      // Token already expired
      return null;
    }

    // Auto-refresh long-lived token when < 7 days remain
    if (
      expiresAt != null &&
      expiresAt - nowSec < TOKEN_REFRESH_THRESHOLD_SEC
    ) {
      try {
        const refreshUrl = new URL(
          "https://graph.instagram.com/refresh_access_token",
        );
        refreshUrl.searchParams.set("grant_type", "ig_refresh_token");
        refreshUrl.searchParams.set("access_token", accessToken);
        const res = await fetch(refreshUrl.toString());
        if (res.ok) {
          const data = (await res.json()) as {
            access_token?: string;
            expires_in?: number;
          };
          if (data.access_token) {
            accessToken = data.access_token;
            expiresAt = nowSec + Number(data.expires_in ?? 5184000);
            await db.execute(
              `UPDATE users
               SET ig_access_token = ?, ig_token_expires_at = ?
               WHERE id = ?`,
              [accessToken, expiresAt, userId],
            );
          }
        }
      } catch {
        // Non-fatal: continue with current valid token
      }
    }

    return {
      igUserId,
      igUsername,
      accessToken,
      expiresAt,
    };
  } catch {
    // Column may not exist if migration hasn't run yet
    return null;
  }
}

/**
 * Exchange an OAuth authorization code from Instagram Login for a 60-day
 * long-lived token and fetch the user's Instagram ID and username.
 */
export async function exchangeInstagramOAuthCode(params: {
  code: string;
  appId: string;
  appSecret: string;
  redirectUri: string;
}): Promise<{
  igUserId: string;
  igUsername: string;
  accessToken: string;
  expiresAt: number;
}> {
  const form = new URLSearchParams();
  form.set("client_id", params.appId);
  form.set("client_secret", params.appSecret);
  form.set("grant_type", "authorization_code");
  form.set("redirect_uri", params.redirectUri);
  form.set("code", params.code);

  const shortRes = await fetch("https://api.instagram.com/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });

  if (!shortRes.ok) {
    const errText = await shortRes.text().catch(() => "");
    throw new Error(
      `Instagram token exchange failed (${shortRes.status}): ${errText.slice(0, 200)}`,
    );
  }

  const shortData = (await shortRes.json()) as {
    access_token?: string;
    user_id?: string | number;
    data?: Array<{ access_token?: string; user_id?: string | number }>;
  };

  const shortToken =
    shortData.access_token ?? shortData.data?.[0]?.access_token ?? "";
  let igUserId = String(
    shortData.user_id ?? shortData.data?.[0]?.user_id ?? "",
  );

  if (!shortToken) {
    throw new Error("Instagram did not return an access token");
  }

  // Upgrade short-lived token (1h) to long-lived token (60 days)
  let finalToken = shortToken;
  let expiresInSec = 5184000; // default 60 days

  try {
    const longUrl = new URL("https://graph.instagram.com/access_token");
    longUrl.searchParams.set("grant_type", "ig_exchange_token");
    longUrl.searchParams.set("client_secret", params.appSecret);
    longUrl.searchParams.set("access_token", shortToken);

    const longRes = await fetch(longUrl.toString());
    if (longRes.ok) {
      const longData = (await longRes.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      if (longData.access_token) {
        finalToken = longData.access_token;
      }
      if (longData.expires_in) {
        expiresInSec = Number(longData.expires_in);
      }
    }
  } catch {
    // Fallback to short-lived token if exchange endpoint is temporarily unavailable
  }

  // Fetch Instagram user_id (Graph ID) and username
  let igUsername = "instagram_creator";
  const meUrl = new URL("https://graph.instagram.com/v21.0/me");
  meUrl.searchParams.set("fields", "user_id,id,username");
  meUrl.searchParams.set("access_token", finalToken);

  const meRes = await fetch(meUrl.toString());
  if (meRes.ok) {
    const meData = (await meRes.json()) as {
      user_id?: string;
      id?: string;
      username?: string;
    };
    if (meData.user_id || meData.id) {
      igUserId = String(meData.user_id ?? meData.id);
    }
    if (meData.username) {
      igUsername = String(meData.username);
    }
  }

  if (!igUserId) {
    throw new Error("Could not resolve Instagram User ID from profile");
  }

  const expiresAt = Math.floor(Date.now() / 1000) + expiresInSec;
  return {
    igUserId,
    igUsername,
    accessToken: finalToken,
    expiresAt,
  };
}

/**
 * Two-step Instagram Graph API Content Publishing:
 *   Step 1: POST https://graph.instagram.com/v21.0/{igUserId}/media
 *   Step 2: POST https://graph.instagram.com/v21.0/{igUserId}/media_publish
 */
export async function publishToInstagramGraph(params: {
  igUserId: string;
  accessToken: string;
  imageUrl: string;
  caption?: string;
  target: "feed" | "story";
}): Promise<{ mediaId: string }> {
  const createUrl = `https://graph.instagram.com/v21.0/${encodeURIComponent(params.igUserId)}/media`;

  const createPayload: Record<string, string> = {
    image_url: params.imageUrl,
    access_token: params.accessToken,
  };

  if (params.target === "story") {
    createPayload.media_type = "STORIES";
  } else if (params.caption) {
    createPayload.caption = params.caption.slice(0, 2200);
  }

  const createRes = await fetch(createUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(createPayload),
  });

  const createData = (await createRes.json().catch(() => ({}))) as {
    id?: string;
    error?: { message?: string; error_user_msg?: string };
  };

  if (!createRes.ok || !createData.id) {
    const detail =
      createData.error?.error_user_msg ||
      createData.error?.message ||
      `HTTP ${createRes.status}`;
    throw new Error(`Instagram media container creation failed: ${detail}`);
  }

  const creationId = String(createData.id);

  // Brief status check loop (up to 3 polls x 1.2s) in case Instagram is still processing the JPEG
  const statusUrl = new URL(
    `https://graph.instagram.com/v21.0/${encodeURIComponent(creationId)}`,
  );
  statusUrl.searchParams.set("fields", "status_code");
  statusUrl.searchParams.set("access_token", params.accessToken);

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const statusRes = await fetch(statusUrl.toString());
      if (statusRes.ok) {
        const statusData = (await statusRes.json()) as {
          status_code?: string;
        };
        if (
          !statusData.status_code ||
          statusData.status_code === "FINISHED"
        ) {
          break;
        }
        if (statusData.status_code === "ERROR") {
          throw new Error("Instagram rejected the media image format.");
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("rejected")) throw err;
    }
    await new Promise((r) => setTimeout(r, 1200));
  }

  const publishUrl = `https://graph.instagram.com/v21.0/${encodeURIComponent(params.igUserId)}/media_publish`;
  const publishRes = await fetch(publishUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      creation_id: creationId,
      access_token: params.accessToken,
    }),
  });

  const publishData = (await publishRes.json().catch(() => ({}))) as {
    id?: string;
    error?: { message?: string; error_user_msg?: string };
  };

  if (!publishRes.ok || !publishData.id) {
    const detail =
      publishData.error?.error_user_msg ||
      publishData.error?.message ||
      `HTTP ${publishRes.status}`;
    throw new Error(`Instagram publish failed: ${detail}`);
  }

  return { mediaId: String(publishData.id) };
}
