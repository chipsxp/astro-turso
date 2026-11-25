/**
 * Idempotent migration: add Instagram OAuth columns to the `users` table
 * for Pure Tier 2 1-Click Instagram Feed & Story publishing.
 *
 * Columns added:
 *   - ig_user_id          TEXT
 *   - ig_username         TEXT
 *   - ig_access_token     TEXT
 *   - ig_token_expires_at INTEGER (unix epoch seconds)
 *
 * Usage:
 *   node --env-file=.env scripts/migrate-users-instagram.mjs
 */

import { createClient as connect } from "@tursodatabase/serverless/compat";

if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
  console.error(
    "Missing TURSO_DATABASE_URL or TURSO_AUTH_TOKEN — make sure .env is loaded.",
  );
  process.exit(1);
}

function getDb() {
  return connect({
    url: process.env.TURSO_DATABASE_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
}

const columns = [
  ["ig_user_id", "TEXT"],
  ["ig_username", "TEXT"],
  ["ig_access_token", "TEXT"],
  ["ig_token_expires_at", "INTEGER"],
];

for (const [colName, colType] of columns) {
  try {
    const db = getDb();
    await db.execute(`ALTER TABLE users ADD COLUMN ${colName} ${colType}`);
    console.log(`✓ Added column users.${colName}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes("duplicate column")) {
      console.log(`• Column users.${colName} already exists — skipped`);
    } else {
      console.error(`✗ Failed adding users.${colName}:`, msg);
      process.exit(1);
    }
  }
}

console.log("\nInstagram user migration complete.");
