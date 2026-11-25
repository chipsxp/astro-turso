import type { APIRoute } from "astro";
import { db } from "../../lib/db";
import { json } from "../../lib/api-response";
import { logAnalyticsEvent } from "../../lib/monetization";

const VALID_PLATFORMS = new Set([
  "facebook",
  "x",
  "linkedin",
  "reddit",
  "pinterest",
  "whatsapp",
  "threads",
  "bluesky",
  "instagram",
  "medium",
]);

// POST /api/share — log a social share event for Articles, Sales, or Events
// Requires: HttpOnly auth_token JWT (handled by middleware; locals.user is guaranteed present)
// Body: { article_id?: number, content_type?: "article" | "sale" | "event", item_id?: number, platform: string, page_path?: string }

export const POST: APIRoute = async ({ request, locals }) => {
  const user = locals.user!;
  let data: Record<string, unknown>;

  try {
    data = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const platform =
    typeof data.platform === "string" ? data.platform.trim() : "";

  if (!VALID_PLATFORMS.has(platform)) {
    return json(
      { error: `platform must be one of: ${[...VALID_PLATFORMS].join(", ")}` },
      400,
    );
  }

  const contentType =
    data.content_type === "sale" || data.content_type === "event"
      ? data.content_type
      : "article";
  const articleId = Number(data.article_id ?? data.item_id ?? 0);
  const pagePath =
    typeof data.page_path === "string" && data.page_path.startsWith("/")
      ? data.page_path
      : "/";

  if (contentType === "article") {
    if (!Number.isInteger(articleId) || articleId < 1) {
      return json({ error: "article_id must be a positive integer" }, 400);
    }

    try {
      await db.execute(
        `INSERT INTO shares (article_id, user_id, platform) VALUES (?, ?, ?)`,
        [articleId, Number(user.id), platform],
      );
      return json({ ok: true }, 201);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("FOREIGN KEY")) {
        return json({ error: "article_id not found" }, 404);
      }
      console.error("[POST /api/share]", msg);
      return json({ error: "Database error" }, 500);
    }
  }

  // Sales & Events shares -> record in analytics_events
  try {
    await logAnalyticsEvent(
      `share_${platform}`,
      contentType,
      Number.isInteger(articleId) && articleId > 0 ? articleId : null,
      pagePath,
      Number(user.id),
    );
    return json({ ok: true }, 201);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[POST /api/share non-article]", msg);
    return json({ error: "Database error" }, 500);
  }
};
