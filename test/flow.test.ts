import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { db, client } from "@/db";
import { withOrg } from "@/db/rls";
import { users, organizations, auditLogs } from "@/db/schema";
import { hashPassword } from "@/lib/auth";
import { createProject, PlanLimitError } from "@/lib/services/projects";
import {
  createOrganization,
  inviteMember,
  acceptInvite,
  listMembers,
  changeRole,
  removeMember,
} from "@/lib/services/members";
import { deleteProject } from "@/lib/services/projects";
import { listAuditLogs } from "@/lib/services/audit";
import { safeErrorDetails } from "@/lib/server-diagnostics";
import { applySubscriptionState } from "@/lib/billing";
import { ForbiddenError } from "@/lib/rbac";
import type { AppContext } from "@/lib/context";

let ownerId: string;
let bobId: string;
let orgId: string;

async function ctxFor(userId: string, role: "owner" | "admin" | "member"): Promise<AppContext> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId));
  return { user, org, role, orgs: [] };
}

before(async () => {
  const [owner] = await db
    .insert(users)
    .values({ email: `owner-${Date.now()}@t.co`, passwordHash: hashPassword("password123") })
    .returning();
  const [bob] = await db
    .insert(users)
    .values({ email: `bob-${Date.now()}@t.co`, passwordHash: hashPassword("password123") })
    .returning();
  ownerId = owner.id;
  bobId = bob.id;
  orgId = await createOrganization(ownerId, "Acme");
});

after(async () => {
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.id, ownerId));
  await db.delete(users).where(eq(users.id, bobId));
  await client.end();
});

test("free plan enforces the project limit", async () => {
  const ctx = await ctxFor(ownerId, "owner"); // free: max 3 projects
  await createProject(ctx, "P1");
  await createProject(ctx, "P2");
  await createProject(ctx, "P3");
  await assert.rejects(() => createProject(ctx, "P4"), PlanLimitError);
  const logs = await withOrg(orgId, (tx) => tx.select().from(auditLogs));
  assert.equal(logs.filter((log) => log.action === "project.created").length, 3);
});

test("free plan enforces the member seat limit (members + pending invites)", async () => {
  const ctx = await ctxFor(ownerId, "owner"); // free: max 2 members; owner is 1
  const { url } = await inviteMember(ctx, "bob@acme.co", "member"); // seats: 1 + 1 pending = 2
  assert.match(url, /\/invite\//);
  await assert.rejects(() => inviteMember(ctx, "carol@acme.co", "member"), PlanLimitError);
  const logs = await withOrg(orgId, (tx) => tx.select().from(auditLogs));
  assert.equal(logs.filter((log) => log.action === "member.invited").length, 1, "failed invitation must not be audited");
});

test("a member cannot invite (RBAC)", async () => {
  const ctx = await ctxFor(ownerId, "member");
  await assert.rejects(() => inviteMember(ctx, "x@acme.co", "member"), ForbiddenError);
});

test("accepting an invite adds a membership", async () => {
  // Re-issue against bob's real email under a fresh invite for acceptance.
  const ctx = await ctxFor(ownerId, "owner");
  // Upgrade first so there's a free seat for the invite.
  await applySubscriptionState(orgId, { plan: "pro", status: "active" });
  const upgraded = await ctxFor(ownerId, "owner");
  const [bob] = await db.select({ email: users.email }).from(users).where(eq(users.id, bobId));
  assert.ok(bob, "Bob must exist in the test database");
  const { invite } = await inviteMember(upgraded, bob.email, "member");

  await acceptInvite(bobId, invite.token);
  const members = await listMembers(upgraded);
  assert.ok(members.some((m) => m.userId === bobId && m.role === "member"));
  const logs = await withOrg(orgId, (tx) => tx.select().from(auditLogs));
  assert.ok(logs.some((log) => log.action === "invitation.accepted" && log.actorUserId === bobId));
  assert.ok(logs.some((log) => log.action === "subscription.upgraded" && log.actorUserId === null));
});

test("owners and admins can view activity, members cannot", async () => {
  const owner = await ctxFor(ownerId, "owner");
  const ownerPage = await listAuditLogs(owner, {});
  assert.ok(ownerPage.rows.length > 0);
  assert.ok(ownerPage.rows.every(({ log }) => log.orgId === orgId));
  assert.ok(ownerPage.rows.some(({ log }) => log.action === "organization.created"));
  assert.ok(ownerPage.rows.some(({ log }) => log.action === "subscription.created"));
  await changeRole(owner, bobId, "admin");
  const admin = await ctxFor(bobId, "admin");
  const adminPage = await listAuditLogs(admin, {});
  assert.ok(adminPage.rows.length > 0);
  assert.ok(adminPage.rows.every(({ log }) => log.orgId === orgId));
  await assert.rejects(() => listAuditLogs({ ...owner, role: "member" }, {}), ForbiddenError);

  const logs = await withOrg(orgId, (tx) => tx.select().from(auditLogs));
  assert.ok(logs.some((log) => log.action === "member.role_changed" && log.resourceId === bobId));
  await removeMember(owner, bobId);
  const afterRemoval = await withOrg(orgId, (tx) => tx.select().from(auditLogs));
  assert.ok(afterRemoval.some((log) => log.action === "member.removed" && log.resourceId === bobId));
});

test("organization creation rolls back if the owner membership insert fails", async () => {
  const before = await db.select({ count: sql<number>`count(*)::int` }).from(organizations);
  await assert.rejects(
    () => createOrganization("00000000-0000-0000-0000-000000000000", "Membership rollback test"),
    (error) => safeErrorDetails(error).databaseCode === "23503",
  );
  const after = await db.select({ count: sql<number>`count(*)::int` }).from(organizations);
  assert.equal(after[0].count, before[0].count, "the organization insert must roll back with the failed membership");
});

test("organization creation rolls back if the audit insert fails", async () => {
  const adminUrl = new URL(process.env.ADMIN_DATABASE_URL ?? "postgres://localhost:5432/postgres");
  adminUrl.pathname = `/${process.env.DB_NAME ?? "saas_starter"}`;
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const orgName = "Audit rollback test";
  try {
    await admin.unsafe(`
      CREATE OR REPLACE FUNCTION fail_audit_insert_for_signup_test() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'organization.created' AND NEW.metadata->>'name' = '${orgName}' THEN
          RAISE EXCEPTION 'forced audit insert failure' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_audit_insert_for_signup_test BEFORE INSERT ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION fail_audit_insert_for_signup_test();
    `).simple();

    const before = await db.select({ count: sql<number>`count(*)::int` }).from(organizations);
    const previousError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(() => createOrganization(ownerId, orgName, "audit-rollback-test"));
    } finally {
      console.error = previousError;
    }
    const after = await db.select({ count: sql<number>`count(*)::int` }).from(organizations);
    assert.equal(after[0].count, before[0].count, "organization, membership, and subscription must roll back");
    const [auditCount] = await admin`SELECT count(*)::int AS count FROM audit_logs WHERE metadata->>'name' = ${orgName}`;
    assert.equal(auditCount.count, 0, "the failed audit insert must not persist");
  } finally {
    await admin.unsafe("DROP TRIGGER IF EXISTS fail_audit_insert_for_signup_test ON audit_logs; DROP FUNCTION IF EXISTS fail_audit_insert_for_signup_test()").simple();
    await admin.end();
  }
});

test("upgrading the plan lifts the project limit", async () => {
  const ctx = await ctxFor(ownerId, "owner"); // now pro: max 50
  await createProject(ctx, "P4");
  await createProject(ctx, "P5");
  await deleteProject(ctx, (await withOrg(orgId, (tx) => tx.select().from(auditLogs))).find((log) => log.action === "project.created" && log.metadata.name === "P5")!.resourceId!);
  const logs = await withOrg(orgId, (tx) => tx.select().from(auditLogs));
  assert.ok(logs.some((log) => log.action === "project.deleted" && log.metadata.name === "P5"));
});


