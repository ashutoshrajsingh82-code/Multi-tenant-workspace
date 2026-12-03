import { and, desc, eq, lt, or, ilike, gte, lte, sql, type SQL } from "drizzle-orm";
import { auditLogs, users } from "@/db/schema";
import { withOrg, type Tx } from "@/db/rls";
import type { AppContext } from "../context";
import { assertCan } from "../rbac";

const SECRET_KEY = /(password|token|secret|cookie|credential|api.?key|authorization|payment.?method)/i;
const ACTION = /^[a-z]+(?:[._][a-z]+)*$/;
const RESOURCE = /^[a-z][a-z0-9_]{0,63}$/;

function cleanMetadata(value: Record<string, unknown>): Record<string, unknown> {
  const clean = (input: unknown, depth: number): unknown => {
    if (depth > 4) return undefined;
    if (input === null || typeof input === "string" || typeof input === "boolean") return input;
    if (typeof input === "number") return Number.isFinite(input) ? input : undefined;
    if (Array.isArray(input)) return input.slice(0, 50).map((v) => clean(v, depth + 1)).filter((v) => v !== undefined);
    if (typeof input === "object") {
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(input)) {
        if (!SECRET_KEY.test(key)) {
          const safe = clean(entry, depth + 1);
          if (safe !== undefined) result[key.slice(0, 80)] = safe;
        }
      }
      return result;
    }
    return undefined;
  };
  return clean(value, 0) as Record<string, unknown>;
}

export interface AuditInput {
  organizationId: string;
  actorUserId: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
}

/** Internal transactional writer. Call only with an authorized tenant transaction. */
export async function createAuditLog(tx: Tx, input: AuditInput): Promise<void> {
  if (!ACTION.test(input.action) || !RESOURCE.test(input.resourceType)) throw new Error("Invalid audit event");
  await tx.insert(auditLogs).values({
    orgId: input.organizationId,
    actorUserId: input.actorUserId,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    metadata: cleanMetadata(input.metadata ?? {}),
  });
}

export interface AuditFilters {
  action?: string;
  resourceType?: string;
  actor?: string;
  from?: string;
  to?: string;
  search?: string;
  before?: string;
}

const PAGE_SIZE = 25;

export async function listAuditLogs(ctx: AppContext, filters: AuditFilters) {
  assertCan(ctx.role, "audit:view");
  const before = filters.before ? decodeCursor(filters.before) : null;
  const conditions: SQL[] = [eq(auditLogs.orgId, ctx.org.id)];
  if (filters.action) conditions.push(eq(auditLogs.action, filters.action));
  if (filters.resourceType) conditions.push(eq(auditLogs.resourceType, filters.resourceType));
  if (filters.actor) {
    const actorSearch = [ilike(users.name, `%${escapeLike(filters.actor)}%`), ilike(users.email, `%${escapeLike(filters.actor)}%`)];
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(filters.actor)) actorSearch.push(eq(auditLogs.actorUserId, filters.actor));
    conditions.push(or(...actorSearch)!);
  }
  if (filters.from && validDate(filters.from)) conditions.push(gte(auditLogs.createdAt, new Date(filters.from)));
  if (filters.to && validDate(filters.to)) conditions.push(lte(auditLogs.createdAt, new Date(`${filters.to}T23:59:59.999Z`)));
  if (filters.search) conditions.push(or(ilike(auditLogs.resourceId, `%${escapeLike(filters.search)}%`), sql`${auditLogs.metadata}::text ILIKE ${`%${escapeLike(filters.search)}%`}`)!);
  if (before) conditions.push(or(lt(auditLogs.createdAt, before.createdAt), and(eq(auditLogs.createdAt, before.createdAt), lt(auditLogs.id, before.id)))!);

  const rows = await withOrg(ctx.org.id, (tx) =>
    tx.select({ log: auditLogs, actorName: users.name, actorEmail: users.email })
      .from(auditLogs).leftJoin(users, eq(auditLogs.actorUserId, users.id))
      .where(and(...conditions)).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).limit(PAGE_SIZE + 1),
  );
  const hasMore = rows.length > PAGE_SIZE;
  const page = rows.slice(0, PAGE_SIZE);
  const last = page.at(-1)?.log;
  return { rows: page, nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null };
}

function validDate(s: string): boolean { return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)); }
function escapeLike(s: string): string { return s.slice(0, 100).replace(/[\\%_]/g, "\\$&"); }
function encodeCursor(date: Date, id: string): string { return Buffer.from(`${date.toISOString()}|${id}`).toString("base64url"); }
function decodeCursor(s: string): { createdAt: Date; id: string } | null {
  try {
    const [date, id] = Buffer.from(s, "base64url").toString().split("|");
    const createdAt = new Date(date);
    return id && !Number.isNaN(createdAt.valueOf()) && /^[0-9a-f-]{36}$/i.test(id) ? { createdAt, id } : null;
  } catch { return null; }
}
