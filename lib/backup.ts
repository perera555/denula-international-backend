import { compare } from "bcryptjs";
import prisma from "@/lib/prisma";
import { Prisma } from "@/app/generated/prisma/client";
import { ApiError } from "@/utils/handleError";

// Full database backup / restore for the admin portal (Backup & restore page).
// Same approach as scripts/db-backup.mjs and scripts/db-restore.mjs:
//  - backup: every table in one consistent, read-only snapshot, as JSON
//  - restore: one transaction - empty every table, put the rows back in
//    foreign-key order (json_populate_recordset keeps the exact column types),
//    reset the counters. If anything fails, nothing changes.
// Uploaded photos/documents live in the Blob store and are NOT in this file.

export const BACKUP_FORMAT = "denula-backup";
// Vercel functions accept / return at most ~4.5 MB; bigger databases use the
// command-line backup (npm run db:backup) instead
export const MAX_WEB_BACKUP_BYTES = 4_200_000;

export type BackupDocument = {
  format: typeof BACKUP_FORMAT;
  version: 1;
  createdAt: string;
  migrations: string[];
  counts: Record<string, number>;
  tables: Record<string, unknown[]>;
};

type Tx = Prisma.TransactionClient;
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function tableNames(db: Tx) {
  const rows = await db.$queryRawUnsafe<{ tablename: string }[]>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename",
  );
  return rows.map((r) => r.tablename);
}

async function migrationNames(db: Tx) {
  const rows = await db.$queryRawUnsafe<{ migration_name: string }[]>(
    "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name",
  );
  return rows.map((r) => r.migration_name);
}

// ---- password check before any backup / restore (5 wrong tries = 15 min lock) ----
const failures = new Map<string, number[]>();
const WINDOW = 15 * 60_000;

export async function confirmAdminPassword(userId: string, password: unknown) {
  const recent = (failures.get(userId) ?? []).filter((t) => Date.now() - t < WINDOW);
  if (recent.length >= 5) {
    throw new ApiError(429, "Too many wrong passwords. Please wait 15 minutes and try again.");
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true } });
  const ok = typeof password == "string" && password.length > 0 && user != null && (await compare(password, user.password));
  if (!ok) {
    failures.set(userId, [...recent, Date.now()]);
    throw new ApiError(401, "Your password is not correct.");
  }
  failures.delete(userId);
}

// ---- backup ----
export async function createBackup(): Promise<BackupDocument> {
  return prisma.$transaction(
    async (tx) => {
      const tables: Record<string, unknown[]> = {};
      const counts: Record<string, number> = {};
      for (const name of await tableNames(tx)) {
        const [{ data }] = await tx.$queryRawUnsafe<{ data: unknown[] }[]>(
          `SELECT coalesce(json_agg(t), '[]'::json) AS data FROM ${ident(name)} t`,
        );
        tables[name] = data;
        counts[name] = data.length;
      }
      return { format: BACKUP_FORMAT, version: 1, createdAt: new Date().toISOString(), migrations: await migrationNames(tx), counts, tables };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 120_000, maxWait: 10_000 },
  );
}

// ---- restore ----
export function parseBackup(text: string): BackupDocument {
  let doc: BackupDocument;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ApiError(400, "This file is not a Denula backup (it is not valid JSON).");
  }
  if (doc?.format != BACKUP_FORMAT || typeof doc.tables != "object" || doc.tables == null || !Array.isArray(doc.migrations)) {
    throw new ApiError(400, "This file is not a Denula backup.");
  }
  return doc;
}

// tables ordered so each comes after the tables it points to
function insertOrder(tables: string[], edges: { child: string; parent: string }[]) {
  const order: string[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (table: string) => {
    if (done.has(table)) return;
    if (visiting.has(table)) throw new ApiError(500, `Tables point to each other in a loop around "${table}" - use the command-line restore.`);
    visiting.add(table);
    for (const e of edges) if (e.child == table && e.parent != table && tables.includes(e.parent)) visit(e.parent);
    visiting.delete(table);
    done.add(table);
    order.push(table);
  };
  tables.forEach(visit);
  return order;
}

// rows of a table that points to itself, parents first
function sortSelfReferences(rows: Record<string, unknown>[], keys: { column: string; refColumn: string }[]) {
  if (keys.length == 0) return rows;
  const placed = new Set<string>();
  const sorted: Record<string, unknown>[] = [];
  let pending = rows;
  while (pending.length) {
    const next: Record<string, unknown>[] = [];
    for (const row of pending) {
      const ready = keys.every(
        ({ column, refColumn }) => row[column] == null || placed.has(`${refColumn}:${row[column]}`) || !rows.some((r) => r[refColumn] == row[column]),
      );
      if (ready) {
        sorted.push(row);
        keys.forEach(({ refColumn }) => placed.add(`${refColumn}:${row[refColumn]}`));
      } else next.push(row);
    }
    if (next.length == pending.length) throw new ApiError(500, "Rows point to each other in a loop - use the command-line restore.");
    pending = next;
  }
  return sorted;
}

export async function restoreBackup(doc: BackupDocument) {
  return prisma.$transaction(
    async (tx) => {
      // 1. the backup must be from the same database version
      const current = await migrationNames(tx);
      const missing = doc.migrations.filter((m) => !current.includes(m));
      const extra = current.filter((m) => !doc.migrations.includes(m));
      if (missing.length || extra.length) {
        throw new ApiError(409, "This backup is from a different version of the system, so it cannot be restored here.");
      }

      const tables = await tableNames(tx);
      const unknown = Object.keys(doc.tables).filter((t) => !tables.includes(t));
      if (unknown.length) throw new ApiError(400, `The backup has tables this database does not: ${unknown.join(", ")}.`);

      const fks = await tx.$queryRawUnsafe<{ child: string; parent: string; columns: string[]; ref_columns: string[] }[]>(`
        SELECT child.relname AS child, parent.relname AS parent,
               (SELECT array_agg(a.attname::text ORDER BY k.n) FROM unnest(c.conkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns,
               (SELECT array_agg(a.attname::text ORDER BY k.n) FROM unnest(c.confkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS ref_columns
        FROM pg_constraint c
        JOIN pg_class child ON child.oid = c.conrelid
        JOIN pg_class parent ON parent.oid = c.confrelid
        WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`);

      // 2. empty everything, then put the backup back
      await tx.$executeRawUnsafe(`TRUNCATE ${tables.map(ident).join(", ")} RESTART IDENTITY CASCADE`);
      const counts: Record<string, number> = {};
      let total = 0;
      for (const table of insertOrder(tables, fks)) {
        const selfKeys = fks
          .filter((f) => f.child == table && f.parent == table && f.columns.length == 1)
          .map((f) => ({ column: f.columns[0], refColumn: f.ref_columns[0] }));
        const rows = sortSelfReferences((doc.tables[table] ?? []) as Record<string, unknown>[], selfKeys);
        for (let i = 0; i < rows.length; i += 500) {
          await tx.$executeRawUnsafe(
            `INSERT INTO ${ident(table)} SELECT * FROM json_populate_recordset(NULL::${ident(table)}, $1::json)`,
            JSON.stringify(rows.slice(i, i + 500)),
          );
        }
        counts[table] = rows.length;
        total += rows.length;
      }

      // 3. autoincrement counters continue after the restored rows
      const serials = await tx.$queryRawUnsafe<{ table: string; column: string }[]>(`
        SELECT c.relname AS table, a.attname AS column FROM pg_attrdef d
        JOIN pg_class c ON c.oid = d.adrelid JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        WHERE c.relnamespace = 'public'::regnamespace AND pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%'`);
      for (const s of serials) {
        await tx.$queryRawUnsafe(
          `SELECT setval(pg_get_serial_sequence('${ident(s.table)}', '${s.column}'), coalesce(max(${ident(s.column)}), 1), max(${ident(s.column)}) IS NOT NULL) FROM ${ident(s.table)}`,
        );
      }
      return { counts, rows: total };
    },
    { timeout: 120_000, maxWait: 10_000 },
  );
}
