
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { withOrg } from "@/db/rls";
import {
  memberships,
  users,
  invitations,
  organizations,
  subscriptions,
  type Invitation,
} from "@/db/schema";
import { assertCan, type Role } from "../rbac";
import { planFor, withinLimit } from "../plans";
import { PlanLimitError } from "./projects";
import type { AppContext } from "../context";
import { createAuditLog } from "./audit";
import { safeErrorDetails } from "../server-diagnostics";

const APP_URL = process.env.APP_URL ?? "http://localhost:3000";
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const VALID_ROLES = ["owner", "admin", "member"] as const;

function isRole(value: string): value is Role {
  return VALID_ROLES.includes(value as Role);
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface MemberRow {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
}

export class InviteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InviteError";
  }
}

/**
 * List members of the current organization.
 * Memberships and users are control-plane tables, so scope every query
 * explicitly to the organization from the server-derived context.
 */
export async function listMembers(ctx: AppContext): Promise<MemberRow[]> {
  const rows = await db
    .select({
      userId: users.id,
      email: users.email,
      name: users.name,
      role: memberships.role,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.orgId, ctx.org.id))
    .orderBy(memberships.createdAt);

  return rows.map((row) => {
    if (!isRole(row.role)) {
      throw new Error("Invalid role stored for organization membership");
    }

    return { ...row, role: row.role };
  });
}

/** List pending invitations under the organization's RLS context. */
export async function listPendingInvites(
  ctx: AppContext,
): Promise<Invitation[]> {
  return withOrg(ctx.org.id, (tx) =>
    tx
      .select()
      .from(invitations)
      .where(isNull(invitations.acceptedAt)),
  );
}

/**
 * Count existing members and outstanding invitations.
 * This count is useful for display and preliminary validation, but by itself
 * does not provide concurrency-safe plan-limit enforcement.
 */
async function seatCount(orgId: string): Promise<number> {
  const [{ members: memberCount }] = await db
    .select({ members: sql<number>`count(*)::int` })
    .from(memberships)
    .where(eq(memberships.orgId, orgId));

  const pendingCount = await withOrg(orgId, async (tx) => {
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(invitations)
      .where(isNull(invitations.acceptedAt));

    return count;
  });

  return memberCount + pendingCount;
}

/** Invite a member, respecting role permissions and the current plan. */
export async function inviteMember(
  ctx: AppContext,
  email: string,
  role: Role,
): Promise<{ invite: Invitation; url: string }> {
  assertCan(ctx.role, "member:invite");

  const normalized = normalizeEmail(email);

  if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new Error("A valid email is required");
  }

  if (!isRole(role) || role === "owner") {
    throw new Error("Invalid invitation role");
  }

  const plan = planFor(ctx.org.plan);
  const used = await seatCount(ctx.org.id);

  if (!withinLimit(plan.maxMembers, used)) {
    throw new PlanLimitError(
      `Your ${plan.name} plan allows ${plan.maxMembers} members. Upgrade to invite more.`,
    );
  }

  // Do not create an invitation for an account already in the organization.
  const [existingUser] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, normalized))
    .limit(1);

  if (existingUser) {
    const [existingMembership] = await db
      .select({ id: memberships.id })
      .from(memberships)
      .where(
        and(
          eq(memberships.orgId, ctx.org.id),
          eq(memberships.userId, existingUser.id),
        ),
      )
      .limit(1);

    if (existingMembership) {
      throw new Error("This user is already a member of the organization");
    }
  }

  const token = `${ctx.org.id}.${randomBytes(32).toString("base64url")}`;

  const invite = await withOrg(ctx.org.id, async (tx) => {
    const [row] = await tx
      .insert(invitations)
      .values({
        orgId: ctx.org.id,
        email: normalized,
        role,
        token,
        invitedBy: ctx.user.id,
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      })
      .returning();

    await createAuditLog(tx, { organizationId: ctx.org.id, actorUserId: ctx.user.id, action: "member.invited", resourceType: "invitation", resourceId: row.id, metadata: { email: normalized, role } });

    return row;
  });

  return {
    invite,
    url: `${APP_URL.replace(/\/+$/, "")}/invite/${token}`,
  };
}

/**
 * Accept an invitation atomically.
 *
 * The authenticated user's ID is supplied by the server action, never
 * directly trusted from a form field. The user's email must match the
 * invitation email. Claiming the invite and creating membership share one
 * transaction, so a failure rolls back both operations.
 */
export async function acceptInvite(
  userId: string,
  token: string,
): Promise<string> {
  if (typeof token !== "string" || token.length > 512) {
    throw new InviteError("Malformed invite");
  }

  const separator = token.indexOf(".");
  if (separator <= 0) {
    throw new InviteError("Malformed invite");
  }

  const orgId = token.slice(0, separator);
  const tokenPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!tokenPattern.test(orgId)) {
    throw new InviteError("Malformed invite");
  }

  return withOrg(orgId, async (tx) => {
    const [user] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) {
      throw new InviteError("User not found");
    }

    // A row lock serializes concurrent attempts for this token.
    const [invite] = await tx
      .select()
      .from(invitations)
      .where(eq(invitations.token, token))
      .limit(1)
      .for("update");

    if (!invite) {
      throw new InviteError("Invite not found");
    }

    if (invite.acceptedAt) {
      throw new InviteError("Invite already used");
    }

    if (invite.expiresAt <= new Date()) {
      throw new InviteError("Invite expired");
    }

    if (normalizeEmail(user.email) !== normalizeEmail(invite.email)) {
      throw new InviteError(
        "This invitation was sent to a different email address",
      );
    }

    if (!isRole(invite.role) || invite.role === "owner") {
      throw new InviteError("Invalid invitation role");
    }

    // Conditional claim is a second guard against double acceptance.
    const [claimed] = await tx
      .update(invitations)
      .set({ acceptedAt: new Date() })
      .where(
        and(
          eq(invitations.id, invite.id),
          isNull(invitations.acceptedAt),
          sql`${invitations.expiresAt} > now()`,
        ),
      )
      .returning({ id: invitations.id });

    if (!claimed) {
      throw new InviteError("Invite is no longer available");
    }

    const [membership] = await tx
      .insert(memberships)
      .values({
        orgId,
        userId,
        role: invite.role,
      })
      .onConflictDoNothing()
      .returning({ id: memberships.id });

    if (!membership) {
      throw new InviteError(
        "You are already a member of this organization",
      );
    }

    await createAuditLog(tx, { organizationId: orgId, actorUserId: userId, action: "invitation.accepted", resourceType: "membership", resourceId: membership.id, metadata: { role: invite.role } });

    return orgId;
  });
}

export interface InvitePreview {
  orgName: string;
  email: string;
  role: Role;
  valid: boolean;
  reason?: string;
}

/** Return invitation details without granting membership. */
export async function getInvitePreview(
  token: string,
): Promise<InvitePreview | null> {
  if (typeof token !== "string" || token.length > 512) {
    return null;
  }

  const separator = token.indexOf(".");
  if (separator <= 0) return null;

  const orgId = token.slice(0, separator);
  const tokenPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!tokenPattern.test(orgId)) return null;

  const invite = await withOrg(orgId, async (tx) => {
    const [row] = await tx
      .select()
      .from(invitations)
      .where(eq(invitations.token, token))
      .limit(1);

    return row;
  });

  if (!invite) return null;

  const [org] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  let reason: string | undefined;

  if (invite.acceptedAt) {
    reason = "This invite has already been used.";
  } else if (invite.expiresAt <= new Date()) {
    reason = "This invite has expired.";
  } else if (!isRole(invite.role) || invite.role === "owner") {
    reason = "This invitation has an invalid role.";
  }

  return {
    orgName: org?.name ?? "an organization",
    email: invite.email,
    role: isRole(invite.role) ? invite.role : "member",
    valid: reason === undefined,
    reason,
  };
}

/** Prevent removing yourself through the member-management action. */
export async function removeMember(
  ctx: AppContext,
  userId: string,
): Promise<void> {
  assertCan(ctx.role, "member:remove");

  if (!userId) throw new Error("User ID is required");

  if (userId === ctx.user.id) {
    throw new Error("You cannot remove yourself");
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_org', ${ctx.org.id}, true)`);
    // Serialize membership-management operations for this organization.
    await tx.execute(
      sql`SELECT id FROM organizations WHERE id = ${ctx.org.id} FOR UPDATE`,
    );

    const [target] = await tx
      .select({ role: memberships.role })
      .from(memberships)
      .where(
        and(
          eq(memberships.orgId, ctx.org.id),
          eq(memberships.userId, userId),
        ),
      )
      .limit(1);

    if (!target) {
      throw new Error("Member not found");
    }
    const [targetUser] = await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);

    if (target.role === "owner") {
      const [{ count }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(memberships)
        .where(
          and(
            eq(memberships.orgId, ctx.org.id),
            eq(memberships.role, "owner"),
          ),
        );

      if (count <= 1) {
        throw new Error("An organization must have at least one owner");
      }
    }

    await tx
      .delete(memberships)
      .where(
        and(
          eq(memberships.orgId, ctx.org.id),
          eq(memberships.userId, userId),
        ),
      );
    await createAuditLog(tx, { organizationId: ctx.org.id, actorUserId: ctx.user.id, action: "member.removed", resourceType: "membership", resourceId: userId, metadata: { memberName: targetUser?.name, email: targetUser?.email, previousRole: target.role } });
  });
}

/** Change a member's role. Only owners can invoke this operation. */
export async function changeRole(
  ctx: AppContext,
  userId: string,
  role: Role,
): Promise<void> {
  assertCan(ctx.role, "member:changeRole");

  if (!userId) throw new Error("User ID is required");
  if (!isRole(role)) throw new Error("Invalid member role");

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_org', ${ctx.org.id}, true)`);
    await tx.execute(
      sql`SELECT id FROM organizations WHERE id = ${ctx.org.id} FOR UPDATE`,
    );

    const [target] = await tx
      .select({ role: memberships.role })
      .from(memberships)
      .where(
        and(
          eq(memberships.orgId, ctx.org.id),
          eq(memberships.userId, userId),
        ),
      )
      .limit(1);

    if (!target) {
      throw new Error("Member not found");
    }
    const [targetUser] = await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);

    // Do not silently permit an owner to demote themselves.
    if (userId === ctx.user.id && role !== "owner") {
      throw new Error("You cannot change your own owner role");
    }

    if (target.role === "owner" && role !== "owner") {
      const [{ count }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(memberships)
        .where(
          and(
            eq(memberships.orgId, ctx.org.id),
            eq(memberships.role, "owner"),
          ),
        );

      if (count <= 1) {
        throw new Error("An organization must have at least one owner");
      }
    }

    await tx
      .update(memberships)
      .set({ role })
      .where(
        and(
          eq(memberships.orgId, ctx.org.id),
          eq(memberships.userId, userId),
        ),
      );
    await createAuditLog(tx, { organizationId: ctx.org.id, actorUserId: ctx.user.id, action: "member.role_changed", resourceType: "membership", resourceId: userId, metadata: { memberName: targetUser?.name ?? targetUser?.email, previousRole: target.role, role } });
  });
}

/** Create an organization, its owner membership, and its initial subscription. */
export async function createOrganization(
  userId: string,
  name: string,
  requestId: string = randomUUID(),
): Promise<string> {
  const trimmed = name.trim();

  if (!trimmed) {
    throw new Error("Organization name is required");
  }

  if (trimmed.length > 120) {
    throw new Error("Organization name must be 120 characters or fewer");
  }

  const slugBase =
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "organization";

  const slug = `${slugBase}-${randomBytes(4).toString("hex")}`;

  let stage = "organization_insert";
  try {
    const orgId = await db.transaction(async (tx) => {
      const [org] = await tx
        .insert(organizations)
        .values({ name: trimmed, slug })
        .returning({ id: organizations.id });

      stage = "owner_membership_insert";
      await tx.insert(memberships).values({
        orgId: org.id,
        userId,
        role: "owner",
      });

      // RLS-protected subscription creation and audit writes use this same
      // transaction and context so any failure rolls back the new organization.
      stage = "rls_context_initialize";
      await tx.execute(
        sql`SELECT set_config('app.current_org', ${org.id}, true)`,
      );

      stage = "subscription_insert";
      await tx.insert(subscriptions).values({
        orgId: org.id,
        plan: "free",
        status: "active",
      });

      stage = "organization_audit_insert";
      await createAuditLog(tx, { organizationId: org.id, actorUserId: userId, action: "organization.created", resourceType: "organization", resourceId: org.id, metadata: { name: trimmed } });
      stage = "subscription_audit_insert";
      await createAuditLog(tx, { organizationId: org.id, actorUserId: userId, action: "subscription.created", resourceType: "subscription", resourceId: org.id, metadata: { toPlan: "free", status: "active" } });

      stage = "transaction_commit";
      return org.id;
    });

    console.info("organization.create.transaction", {
      requestId,
      stage: "transaction_commit",
      transactionOutcome: "committed",
    });
    return orgId;
  } catch (error) {
    console.error("organization.create.transaction", {
      requestId,
      stage,
      transactionOutcome: stage === "transaction_commit" ? "unknown" : "rolled_back",
      ...safeErrorDetails(error),
    });
    throw error;
  }
}
