import { defineMiddleware } from "astro:middleware";
import { jwtVerify } from "jose";
import { db } from "./lib/db";

// Routes that skip auth entirely regardless of method.
const PUBLIC_PATHS = [
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/logout",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/api/articles/view",
  "/api/analytics/track",
];
const WRITE_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

// Module-level secret key — TextEncoder is only called once at startup
const JWT_SECRET_KEY = new TextEncoder().encode(import.meta.env.JWT_SECRET);

// Bounded in-memory user lookup cache to eliminate DB round trip on every authenticated request
interface UserCacheEntry {
  user: { id: string; role: string } | null;
  expiresAt: number;
}
const userCache = new Map<number, UserCacheEntry>();
const USER_CACHE_TTL_MS = 30_000; // 30 seconds
const MAX_USER_CACHE_ENTRIES = 1_000;

// ── CSP builder ───────────────────────────────────────────────────────────────
// Directives shared across every CSP tier (admin / shop / public)
const BASE_CSP: Record<string, string> = {
  "default-src": "'self'",
  "img-src":
    "'self' data: blob: https://res.cloudinary.com https://www.paypalobjects.com https://*.google-analytics.com https://www.googletagmanager.com",
  "font-src": "'self'",
  "connect-src": "'self'",
  "frame-src": "'none'",
  "frame-ancestors": "'none'",
  "object-src": "'none'",
  "base-uri": "'self'",
};

function buildCsp(overrides: Record<string, string>): string {
  return Object.entries({ ...BASE_CSP, ...overrides })
    .map(([k, v]) => `${k} ${v}`)
    .join("; ");
}

// Hoist static CSP tiers to avoid rebuilding per request
const FOUC_HASH = "'sha256-HPPfxiskdCPpqDyDMT/Cc9sakRhGIC0x+o5OZyk+BdM='";

const ADMIN_CSP = buildCsp({
  "script-src": "'self' 'unsafe-inline'",
  "style-src": "'self' 'unsafe-inline'",
  "form-action": "'self' https://www.paypal.com",
});

const SHOP_CSP = buildCsp({
  "script-src": `'self' ${FOUC_HASH} https://www.paypal.com https://www.googletagmanager.com`,
  "style-src": "'self' 'unsafe-inline'",
  "connect-src":
    "'self' https://www.paypal.com https://api.paypal.com https://api-m.paypal.com https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com",
  "form-action": "'self' https://www.paypal.com",
});

const PUBLIC_CSP = buildCsp({
  "script-src": `'self' ${FOUC_HASH} https://www.googletagmanager.com`,
  "style-src": "'self' 'unsafe-inline'",
  "connect-src":
    "'self' https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com",
  "form-action": "'self' https://www.paypal.com",
});

// Minimal CSP for non-image /api/* JSON endpoints to avoid sending a 580-char document policy
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname } = new URL(context.request.url);
  const method = context.request.method;

  // Auth is required for:
  //   - all server-rendered admin pages (except the login page itself at /admin)
  //   - all /api/admin/* routes (any method)
  //   - write-method calls to any /api/* route (except PUBLIC_PATHS)
  const needsAuth =
    (pathname.startsWith("/admin/") && pathname !== "/admin/") ||
    pathname.startsWith("/api/admin/") ||
    (pathname.startsWith("/api/") &&
      WRITE_METHODS.has(method) &&
      !PUBLIC_PATHS.includes(pathname));

  // --- Always attempt to identify the logged-in user from the cookie ---
  // This runs on every route so that public pages (e.g. /blog/[slug]) can
  // still access Astro.locals.user and render auth-aware UI (e.g. SocialShare).
  const cookieHeader = context.request.headers.get("Cookie") ?? "";
  const tokenMatch = cookieHeader.match(/(?:^|;\s*)auth_token=([^;]+)/);
  const token = tokenMatch?.[1] ?? null;

  if (token) {
    try {
      const { payload } = await jwtVerify(token, JWT_SECRET_KEY);
      const userId = Number(String(payload.sub ?? ""));
      if (Number.isInteger(userId) && userId >= 1) {
        const now = Date.now();
        const cached = userCache.get(userId);
        if (cached && now < cached.expiresAt) {
          if (cached.user) context.locals.user = cached.user;
        } else {
          const userResult = await db.execute(
            "SELECT id, role, status FROM users WHERE id = ?",
            [userId],
          );
          const userRow = userResult.rows[0];
          const activeUser =
            userRow && String(userRow.status) === "active"
              ? {
                  id: String(userRow.id),
                  role: String(userRow.role),
                }
              : null;

          if (userCache.size >= MAX_USER_CACHE_ENTRIES) {
            const oldest = userCache.keys().next().value;
            if (oldest !== undefined) userCache.delete(oldest);
          }
          userCache.set(userId, {
            user: activeUser,
            expiresAt: now + USER_CACHE_TTL_MS,
          });

          if (activeUser) {
            context.locals.user = activeUser;
          }
        }
      }
    } catch {
      // Invalid or expired token — locals.user stays undefined
    }
  }

  // --- Enforce auth on protected routes ---
  if (needsAuth && !context.locals.user) {
    const isApiRoute = pathname.startsWith("/api/");
    if (isApiRoute) return unauthorized("Missing or invalid session", pathname);
    return context.redirect("/admin", 302);
  }

  // --- Admin-only sections: authors are limited to articles, sales and events ---
  if (
    context.locals.user &&
    context.locals.user.role !== "admin" &&
    ADMIN_ONLY_PATHS.some((re) => re.test(pathname))
  ) {
    if (pathname.startsWith("/api/")) {
      return addSecurityHeaders(
        new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
        pathname,
      );
    }
    return context.redirect("/admin/dashboard", 302);
  }

  return addSecurityHeaders(await next(), pathname);
});

const ADMIN_ONLY_PATHS = [
  /^\/admin\/(users|analytics|ads|settings|media-audit)(?:\/|$)/,
  /^\/api\/admin\/(ads|settings|panels|media-audit)(?:\/|$)/,
];

function addSecurityHeaders(response: Response, pathname: string): Response {
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );

  // HSTS — force HTTPS for 2 years on this domain and all subdomains.
  // Do NOT add `; preload` until the domain is submitted to hstspreload.org.
  response.headers.set(
    "Strict-Transport-Security",
    "max-age=63072000; includeSubDomains",
  );

  // CSP Phase 1 — Report-Only (audit, no blocking).
  // Violations appear in browser DevTools → Console as "[Report Only] Refused to..."
  // Phase 2: compute sha256 hash of the anti-FOUC inline script in BlogLayout.astro
  // and switch to enforced Content-Security-Policy with per-pathname split.
  // Admin pages will keep 'unsafe-inline' due to define:vars in [slug].astro.
  // Anchored regex avoids false matches: /admin-panel → not admin, /shopify → not shop
  const isNonImageApi =
    pathname.startsWith("/api/") && !pathname.startsWith("/api/inline-images/");
  const isAdmin = /^\/admin(?:\/|$)/.test(pathname);
  const isShop = /^\/shop(?:\/|$)/.test(pathname);
  const csp = isNonImageApi
    ? API_CSP
    : isAdmin
      ? ADMIN_CSP
      : isShop
        ? SHOP_CSP
        : PUBLIC_CSP;
  response.headers.set("Content-Security-Policy-Report-Only", csp);

  return response;
}

function unauthorized(message: string, pathname: string): Response {
  return addSecurityHeaders(
    new Response(JSON.stringify({ error: message }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    }),
    pathname,
  );
}
