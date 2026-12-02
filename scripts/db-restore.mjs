// Denula restore: puts a backup made by db-backup.mjs back into the database.
//
//   npm run db:restore                          -> lists the backups
//   npm run db:restore -- denula-2026-12-02_21-00
//   npm run db:restore -- <backup> --no-files   -> database only
//
// Safety:
//  - the target must have the same migrations as the backup
//    (run `npx prisma migrate deploy --config prisma7.config.ts` first on a new database)
//  - you must type RESTORE to confirm (or pass --yes)
//  - a "pre-restore" backup of the current data is taken first
//  - the database part runs in ONE transaction: if anything fails, nothing changes
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { put } from "@vercel/blob";
import { BACKUP_ROOT, backup, databaseUrl } from "./db-backup.mjs";

const CHUNK = 500; // rows per INSERT
const CONTENT_TYPES = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".mp4": "video/mp4" };

async function listBackups() {
  const dirs = (await readdir(BACKUP_ROOT, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && d.name.startsWith("denula-"));
  return dirs.map((d) => d.name).sort().reverse();
}

// tables in an order where every table comes after the tables it points to
function insertOrder(tables, edges) {
  const order = [];
  const done = new Set();
  const visiting = new Set();
  const visit = (table) => {
    if (done.has(table)) return;
    if (visiting.has(table)) throw new Error(`Foreign keys form a loop around "${table}" - restore needs a manual plan.`);
    visiting.add(table);
    for (const e of edges) if (e.child == table && e.parent != table && tables.includes(e.parent)) visit(e.parent);
    visiting.delete(table);
    done.add(table);
    order.push(table);
  };
  tables.forEach(visit);
  return order;
}

// rows of a self-referencing table (e.g. a parent record) sorted so parents go in first
function sortSelfReferences(rows, selfKeys) {
  if (selfKeys.length == 0) return rows;
  const placed = new Set();
  const sorted = [];
  let pending = rows;
  while (pending.length) {
    const next = [];
    for (const row of pending) {
      const ready = selfKeys.every(({ column, refColumn }) => row[column] == null || placed.has(`${refColumn}:${row[column]}`) || !rows.some((r) => r[refColumn] == row[column]));
      if (ready) {
        sorted.push(row);
        selfKeys.forEach(({ refColumn }) => placed.add(`${refColumn}:${row[refColumn]}`));
      } else next.push(row);
    }
    if (next.length == pending.length) throw new Error("Self-referencing rows form a loop - restore needs a manual plan.");
    pending = next;
  }
  return sorted;
}

async function filesIn(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesIn(full, base)));
    else out.push({ full, pathname: path.relative(base, full).split(path.sep).join("/") });
  }
  return out;
}

async function restore(name, { yes, files }) {
  const dir = path.isAbsolute(name) ? name : path.join(BACKUP_ROOT, name);
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  if (manifest.app != "denula-international-backend") throw new Error("This folder is not a Denula backup.");

  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    // 1. same database structure?
    const { rows: mig } = await client.query("SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name").catch(() => ({ rows: [] }));
    const target = mig.map((r) => r.migration_name);
    const missing = manifest.migrations.filter((m) => !target.includes(m));
    const extra = target.filter((m) => !manifest.migrations.includes(m));
    if (missing.length) throw new Error(`The database is missing migrations: ${missing.join(", ")}. Run: npx prisma migrate deploy --config prisma7.config.ts`);
    if (extra.length) throw new Error(`The database has newer migrations than the backup (${extra.join(", ")}). Restore into a database at the backup's version.`);

    const host = new URL(databaseUrl()).host;
    const tables = Object.keys(manifest.tables).filter((t) => t != "_prisma_migrations");
    const rowCount = tables.reduce((sum, t) => sum + manifest.tables[t], 0);
    console.log(`\nBackup:   ${path.basename(dir)}  (made ${new Date(manifest.createdAt).toLocaleString("en-GB", { timeZone: "Asia/Colombo" })})`);
    console.log(`Contains: ${tables.length} tables, ${rowCount} rows${files ? `, ${manifest.files} files` : ""}`);
    console.log(`Target:   ${host}`);
    console.log("ALL current data in the target database will be REPLACED by this backup.\n");

    // 2. confirm
    if (!yes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question('Type RESTORE to continue: ');
      rl.close();
      if (answer.trim() != "RESTORE") {
        console.log("Cancelled - nothing was changed.");
        return;
      }
    }

    // 3. safety copy of what is there now
    console.log("\nTaking a safety backup of the current data first...");
    await backup({ label: "pre-restore", files, log: (m) => console.log(`  ${m}`) });

    // 4. replace the data - all or nothing
    const { rows: fks } = await client.query(`
      SELECT child.relname AS child, parent.relname AS parent,
             (SELECT array_agg(a.attname ORDER BY k.n) FROM unnest(c.conkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns,
             (SELECT array_agg(a.attname ORDER BY k.n) FROM unnest(c.confkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS ref_columns
      FROM pg_constraint c
      JOIN pg_class child ON child.oid = c.conrelid
      JOIN pg_class parent ON parent.oid = c.confrelid
      WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`);
    const order = insertOrder(tables, fks);

    console.log("\nRestoring the database...");
    await client.query("BEGIN");
    try {
      await client.query(`TRUNCATE ${tables.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
      for (const table of order) {
        let rows = JSON.parse(await readFile(path.join(dir, "db", `${table}.json`), "utf8"));
        const selfKeys = fks
          .filter((f) => f.child == table && f.parent == table && f.columns.length == 1)
          .map((f) => ({ column: f.columns[0], refColumn: f.ref_columns[0] }));
        rows = sortSelfReferences(rows, selfKeys);
        for (let i = 0; i < rows.length; i += CHUNK) {
          // json_populate_recordset turns the JSON back into the exact column types
          await client.query(`INSERT INTO "${table}" SELECT * FROM json_populate_recordset(NULL::"${table}", $1::json)`, [JSON.stringify(rows.slice(i, i + CHUNK))]);
        }
        if (rows.length) console.log(`  ${table}: ${rows.length}`);
      }
      // serial / autoincrement counters continue after the restored rows
      const { rows: serials } = await client.query(`
        SELECT c.relname AS table, a.attname AS column FROM pg_attrdef d
        JOIN pg_class c ON c.oid = d.adrelid JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        WHERE c.relnamespace = 'public'::regnamespace AND pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%'`);
      for (const s of serials) {
        await client.query(`SELECT setval(pg_get_serial_sequence('"${s.table}"', '${s.column}'), coalesce(max("${s.column}"), 1), max("${s.column}") IS NOT NULL) FROM "${s.table}"`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error(`${error.message} - the database was NOT changed.`);
    }
    console.log(`Database restored: ${rowCount} rows.`);
  } finally {
    await client.end();
  }

  // 5. uploaded files (overwrites same names; files added after the backup are left alone)
  if (files && manifest.files > 0) {
    if (!process.env.BLOB_READ_WRITE_TOKEN) {
      console.log("Files: skipped (BLOB_READ_WRITE_TOKEN not set).");
      return;
    }
    const list = await filesIn(path.join(dir, "files"));
    for (const file of list) {
      await put(file.pathname, await readFile(file.full), {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: CONTENT_TYPES[path.extname(file.pathname).toLowerCase()] ?? "application/octet-stream",
      });
    }
    console.log(`Files restored: ${list.length}`);
  }
  console.log("\nRestore complete.");
}

const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith("--"));
try {
  if (!name) {
    const backups = await listBackups();
    console.log(backups.length ? `Backups in ${BACKUP_ROOT}:\n  ${backups.join("\n  ")}\n\nRestore one with: npm run db:restore -- <name>` : `No backups found in ${BACKUP_ROOT}.`);
  } else {
    if (!(await stat(path.isAbsolute(name) ? name : path.join(BACKUP_ROOT, name)).catch(() => null))) throw new Error(`Backup not found: ${name}`);
    await restore(name, { yes: args.includes("--yes"), files: !args.includes("--no-files") });
  }
} catch (error) {
  console.error(`\nRestore FAILED: ${error.message}`);
  process.exit(1);
}
