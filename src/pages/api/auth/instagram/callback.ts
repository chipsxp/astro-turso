import type { APIRoute } from "astro";
import { db } from "../../../../lib/db";
import {
  exchangeInstagramOAuthCode,
  getInstagramOAuthConfig,
  verifyInstagramOAuthState,
} from "../../../../lib/instagram";

/**
 * GET /api/auth/instagram/callback?code=...&state=...
 * Completes the Instagram API with Instagram Login OAuth handshake, saves
 * the long-lived token on `users`, and redirects back to the post's share panel.
 */
export const GET: APIRoute = async ({ request, redirect }) => {
  const url = new URL(request.url);
  const code = (url.searchParams.get("code") ?? "").replace(/#_$/, "").trim();
  const stateParam = (url.searchParams.get("state") ?? "").trim();
  const oauthError = url.searchParams.get("error");

  const verifiedState = stateParam
    ? await verifyInstagramOAuthState(stateParam)
    : null;
  const returnTo = verifiedState?.returnTo ?? "/admin/dashboard";
  const sep = returnTo.includes("?") ? "&" : "?";

  if (oauthError || !code || !verifiedState) {
    return redirect(
      `${returnTo}${sep}ig_error=${encodeURIComponent(oauthError || "oauth_cancelled")}#share-panel`,
      302,
    );
  }

  const config = getInstagramOAuthConfig(url.origin);
  if (!config) {
    return redirect(
      `${returnTo}${sep}ig_error=not_configured#share-panel`,
      302,
    );
  }

  try {
    const account = await exchangeInstagramOAuthCode({
      code,
      appId: config.appId,
      appSecret: config.appSecret,
      redirectUri: config.redirectUri,
    });

    await db.execute(
      `UPDATE users
       SET ig_user_id = ?,
           ig_username = ?,
           ig_access_token = ?,
           ig_token_expires_at = ?
       WHERE id = ?`,
      [
        account.igUserId,
        account.igUsername,
        account.accessToken,
        account.expiresAt,
        verifiedState.userId,
      ],
    );

    return redirect(`${returnTo}${sep}ig_connected=1#share-panel`, 302);
  } catch (err) {
    console.error("[GET /api/auth/instagram/callback]", err);
    return redirect(
      `${returnTo}${sep}ig_error=exchange_failed#share-panel`,
      302,
    );
  }
};
