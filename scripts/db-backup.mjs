// Denula backup: the whole database + uploaded files, into a dated folder.
//
//   npm run db:backup                    -> backups/denula-2026-12-02_21-00/
//   npm run db:backup -- --keep 14       -> also deletes all but the newest 14 backups
//   npm run db:backup -- --no-files      -> database only
//
// Reads DATABASE_URL_UNPOOLED / DATABASE_URL and BLOB_READ_WRITE_TOKEN from
// .env.local / .env (run `vercel env pull .env.local` to get production's).
// Backups hold customer data: they stay on this computer (backups/ is
// git-ignored) and must never be committed - this repository is public.
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { get, list } from "@vercel/blob";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(ROOT, ".env.local"), quiet: true });
dotenv.config({ path: path.join(ROOT, ".env"), quiet: true });

export const BACKUP_ROOT = process.env.BACKUP_DIR || path.join(ROOT, "backups");

export function databaseUrl() {
  const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (put it in .env.local - `vercel env pull .env.local`).");
  // say explicitly what pg already does (full certificate check) - avoids its sslmode warning
  return url.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full");
}

const stamp = () => new Date().toLocaleString("sv-SE", { timeZone: "Asia/Colombo" }).slice(0, 16).replace(" ", "_").replace(":", "-");

export async function backup({ label = "", files = true, log = console.log } = {}) {
  const name = `denula-${stamp()}${label ? `-${label}` : ""}`;
  const dir = path.join(BACKUP_ROOT, name);
  await mkdir(path.join(dir, "db"), { recursive: true });

  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  const manifest = { app: "denula-international-backend", format: 1, createdAt: new Date().toISOString(), tables: {}, migrations: [], files: 0 };
  try {
    // one consistent snapshot of every table
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
    for (const { tablename } of tables) {
      const { rows } = await client.query(`SELECT coalesce(json_agg(t), '[]'::json) AS data FROM "${tablename}" t`);
      await writeFile(path.join(dir, "db", `${tablename}.json`), JSON.stringify(rows[0].data));
      manifest.tables[tablename] = rows[0].data.length;
    }
    if (manifest.tables._prisma_migrations != undefined) {
      const { rows } = await client.query("SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name");
      manifest.migrations = rows.map((r) => r.migration_name);
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
  const rowCount = Object.entries(manifest.tables).filter(([t]) => t != "_prisma_migrations").reduce((sum, [, n]) => sum + n, 0);
  log(`Database: ${Object.keys(manifest.tables).length} tables, ${rowCount} rows`);

  // uploaded files (photos, documents) from the private Vercel Blob store
  if (files && process.env.BLOB_READ_WRITE_TOKEN) {
    let cursor;
    do {
      const page = await list({ cursor, limit: 1000 });
      for (const blob of page.blobs) {
        const result = await get(blob.pathname, { access: "private" });
        if (result == null || result.statusCode != 200) continue;
        const target = path.join(dir, "files", ...blob.pathname.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(await new Response(result.stream).arrayBuffer()));
        manifest.files++;
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    log(`Files: ${manifest.files}`);
  } else if (files) {
    log("Files: skipped (BLOB_READ_WRITE_TOKEN not set)");
  }

  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  log(`Backup saved: ${dir}`);
  return dir;
}

// keep only the newest `keep` automatic/manual backups (pre-restore safety copies are never deleted)
export async function prune(keep, log = console.log) {
  const names = (await readdir(BACKUP_ROOT, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && /^denula-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}$/.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse();
  for (const old of names.slice(keep)) {
    await rm(path.join(BACKUP_ROOT, old), { recursive: true, force: true });
    log(`Deleted old backup: ${old}`);
  }
}

// run as a command
if (process.argv[1] && path.resolve(process.argv[1]) == fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const keepIndex = args.indexOf("--keep");
  const keep = keepIndex >= 0 ? Number(args[keepIndex + 1]) : null;
  try {
    console.log(`Denula backup - ${new Date().toLocaleString("en-GB", { timeZone: "Asia/Colombo" })}`);
    await backup({ files: !args.includes("--no-files") });
    if (keep && keep > 0) await prune(keep);
  } catch (error) {
    console.error(`Backup FAILED: ${error.message}`);
    process.exit(1);
  }
}
