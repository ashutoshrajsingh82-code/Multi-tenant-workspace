
"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireContext } from "@/lib/context";
import { getCurrentUser } from "@/lib/auth";
import {
  inviteMember,
  removeMember,
  changeRole,
  acceptInvite,
  InviteError,
} from "@/lib/services/members";
import { PlanLimitError } from "@/lib/services/projects";
import { ForbiddenError, type Role } from "@/lib/rbac";
import type { FormState } from "./auth";

export type InviteState = { error?: string; url?: string } | undefined;

function parseInviteRole(value: FormDataEntryValue | null): Role {
  if (value !== "member" && value !== "admin") {
    throw new Error("Invalid invitation role");
  }

  return value;
}

function parseMemberRole(value: FormDataEntryValue | null): Role {
  if (value !== "member" && value !== "admin" && value !== "owner") {
    throw new Error("Invalid member role");
  }

  return value;
}

function getString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function inviteErrorMessage(error: unknown): string {
  if (
    error instanceof PlanLimitError ||
    error instanceof ForbiddenError ||
    error instanceof InviteError
  ) {
    return error.message;
  }

  if (error instanceof Error) {
    return error.message;
  }

  return "Unable to create the invitation. Please try again.";
}

export async function invite(
  _prev: InviteState,
  formData: FormData,
): Promise<InviteState> {
  const ctx = await requireContext();

  try {
    const email = getString(formData, "email");
    const role = parseInviteRole(formData.get("role"));

    const { url } = await inviteMember(ctx, email, role);

    revalidatePath("/dashboard/members");
    return { url };
  } catch (error) {
    return { error: inviteErrorMessage(error) };
  }
}

export async function kickMember(formData: FormData): Promise<void> {
  const ctx = await requireContext();
  const userId = getString(formData, "userId");

  if (!userId) {
    throw new Error("Member ID is required");
  }

  await removeMember(ctx, userId);
  revalidatePath("/dashboard/members");
}

export async function setRole(formData: FormData): Promise<void> {
  const ctx = await requireContext();
  const userId = getString(formData, "userId");
  const role = parseMemberRole(formData.get("role"));

  if (!userId) {
    throw new Error("Member ID is required");
  }

  await changeRole(ctx, userId, role);
  revalidatePath("/dashboard/members");
}

export async function accept(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const token = getString(formData, "token");

  if (!token || token.length > 512) {
    return { error: "Invalid invitation link." };
  }

  const user = await getCurrentUser();

  if (!user) {
    redirect(`/login?next=${encodeURIComponent(`/invite/${token}`)}`);
  }

  try {
    await acceptInvite(user.id, token);
  } catch (error) {
    if (error instanceof InviteError) {
      return { error: error.message };
    }

    // Avoid exposing database errors or internal implementation details.
    return {
      error: "Unable to accept this invitation. Please try again.",
    };
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/members");
  redirect("/dashboard");
}
