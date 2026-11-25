import type { APIRoute } from "astro";
import { json } from "../../../../lib/api-response";
import { requireUser } from "../../../../lib/auth";
import { db } from "../../../../lib/db";
import {
  createInstagramOAuthState,
  getInstagramOAuthConfig,
  sanitizeReturnToPath,
} from "../../../../lib/instagram";

/**
 * GET /api/auth/instagram?returnTo=/blog/my-post
 * Initiates the Meta "Instagram API with Instagram Login" OAuth 2.0 flow.
 */
export const GET: APIRoute = async ({ request, locals, redirect }) => {
  const user = requireUser(locals);
  const url = new URL(request.url);
  const returnTo = sanitizeReturnToPath(url.searchParams.get("returnTo"));

  if (!user) {
    return redirect("/admin", 302);
  }

  const config = getInstagramOAuthConfig(url.origin);
  if (!config) {
    const sep = returnTo.includes("?") ? "&" : "?";
    return redirect(`${returnTo}${sep}ig_error=not_configured#share-panel`, 302);
  }

  const state = await createInstagramOAuthState(Number(user.id), returnTo);

  const authUrl = new URL("https://www.instagram.com/oauth/authorize");
  authUrl.searchParams.set("enable_fb_login", "0");
  authUrl.searchParams.set("force_authentication", "1");
  authUrl.searchParams.set("client_id", config.appId);
  authUrl.searchParams.set("redirect_uri", config.redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set(
    "scope",
    "instagram_business_basic,instagram_business_content_publish",
  );
  authUrl.searchParams.set("state", state);

  return redirect(authUrl.toString(), 302);
};

/**
 * DELETE /api/auth/instagram
 * Disconnects the logged-in user's linked Instagram account.
 */
export const DELETE: APIRoute = async ({ locals }) => {
  const user = requireUser(locals);
  if (!user) {
    return json({ error: "Authentication required" }, 401);
  }

  try {
    await db.execute(
      `UPDATE users
       SET ig_user_id = NULL,
           ig_username = NULL,
           ig_access_token = NULL,
           ig_token_expires_at = NULL
       WHERE id = ?`,
      [Number(user.id)],
    );
    return json({ disconnected: true }, 200);
  } catch (err) {
    console.error("[DELETE /api/auth/instagram]", err);
    return json({ error: "Failed to disconnect Instagram account" }, 500);
  }
};
