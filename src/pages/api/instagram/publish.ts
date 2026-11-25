import type { APIRoute } from "astro";
import { json } from "../../../lib/api-response";
import { requireUser } from "../../../lib/auth";
import { buildInstagramImageUrl } from "../../../lib/cloudinary";
import { db } from "../../../lib/db";
import {
  getInstagramAccountForUser,
  publishToInstagramGraph,
} from "../../../lib/instagram";
import { logAnalyticsEvent } from "../../../lib/monetization";
import { createRateLimiter } from "../../../lib/rate-limit";

// 10 Instagram direct publishes per user per 15 minutes
const publishLimiter = createRateLimiter({
  limit: 10,
  windowMs: 15 * 60 * 1000,
});

/**
 * POST /api/instagram/publish
 * Direct 1-Click server-to-Instagram publishing for Articles, Sales, and Events.
 * Body: {
 *   target: "feed" | "story",
 *   image_url: string,
 *   caption?: string,
 *   content_type?: "article" | "sale" | "event",
 *   item_id?: number,
 *   page_path?: string
 * }
 */
export const POST: APIRoute = async ({ request, locals }) => {
  const user = requireUser(locals);
  if (!user) {
    return json({ error: "Authentication required" }, 401);
  }

  const userId = Number(user.id);
  const rateKey = `ig-pub:${userId}`;
  if (publishLimiter.limited(rateKey)) {
    return json(
      { error: "Too many Instagram publish requests. Please wait a few minutes." },
      429,
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const target =
    body.target === "story"
      ? "story"
      : body.target === "feed"
        ? "feed"
        : null;
  if (!target) {
    return json({ error: "target must be 'feed' or 'story'" }, 400);
  }

  const rawImageUrl =
    typeof body.image_url === "string" ? body.image_url.trim() : "";
  if (!rawImageUrl) {
    return json(
      {
        error:
          "Instagram requires an image to publish. Please add a cover/featured image to this post first.",
      },
      400,
    );
  }

  const formattedImageUrl = buildInstagramImageUrl(rawImageUrl, target);
  if (!formattedImageUrl) {
    return json(
      { error: "Image URL must be a valid HTTPS image URL" },
      400,
    );
  }

  const caption =
    typeof body.caption === "string" ? body.caption.trim().slice(0, 2200) : "";
  const contentType =
    body.content_type === "sale" || body.content_type === "event"
      ? body.content_type
      : "article";
  const itemId =
    body.item_id != null && Number.isInteger(Number(body.item_id)) && Number(body.item_id) > 0
      ? Number(body.item_id)
      : null;
  const pagePath =
    typeof body.page_path === "string" && body.page_path.startsWith("/")
      ? body.page_path
      : "/";

  const igAccount = await getInstagramAccountForUser(userId);
  if (!igAccount) {
    return json(
      {
        error: "No connected Instagram account found. Please connect your Instagram account first.",
        needs_connect: true,
      },
      403,
    );
  }

  publishLimiter.record(rateKey);

  try {
    const { mediaId } = await publishToInstagramGraph({
      igUserId: igAccount.igUserId,
      accessToken: igAccount.accessToken,
      imageUrl: formattedImageUrl,
      caption,
      target,
    });

    // Log share for author gamification (articles -> shares table; all -> analytics_events)
    if (contentType === "article" && itemId) {
      try {
        await db.execute(
          `INSERT INTO shares (article_id, user_id, platform) VALUES (?, ?, 'instagram')`,
          [itemId, userId],
        );
      } catch {
        // Ignore analytics failure so publish response still succeeds
      }
    } else {
      try {
        await logAnalyticsEvent(
          "share_instagram",
          contentType,
          itemId,
          pagePath,
          userId,
        );
      } catch {
        // Non-fatal
      }
    }

    return json(
      {
        ok: true,
        published: true,
        target,
        media_id: mediaId,
        username: igAccount.igUsername,
      },
      200,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Instagram publish failed";
    console.error("[POST /api/instagram/publish]", msg);
    return json({ error: msg }, 502);
  }
};
