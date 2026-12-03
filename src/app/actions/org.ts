"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getCurrentUser } from "@/lib/auth";
import { setActiveOrg } from "@/lib/context";
import { createOrganization } from "@/lib/services/members";
import { getRequestCorrelationId, safeErrorDetails } from "@/lib/server-diagnostics";
import type { FormState } from "./auth";

export async function createOrg(_prev: FormState, formData: FormData): Promise<FormState> {
  const requestId = await getRequestCorrelationId();
  let user;
  try {
    user = await getCurrentUser();
  } catch (error) {
    console.error("organization.create.failed", {
      requestId,
      stage: "session_lookup",
      transactionOutcome: "not_started",
      ...safeErrorDetails(error),
    });
    return { error: `We couldn't verify your session. Please sign in again. Reference: ${requestId}` };
  }
  if (!user) redirect("/login");
  const name = String(formData.get("name") ?? "");
  if (!name.trim()) return { error: "Organization name is required" };

  let orgId: string;
  try {
    orgId = await createOrganization(user.id, name, requestId);
  } catch {
    return { error: `We couldn't create your organization. Please try again. Reference: ${requestId}` };
  }

  try {
    const active = await setActiveOrg(user.id, orgId);
    if (!active) throw new Error("membership_not_found");
  } catch (error) {
    console.error("organization.create.failed", {
      requestId,
      stage: "activate_organization",
      transactionOutcome: "committed",
      ...safeErrorDetails(error),
    });
    return { error: `Your organization was created, but couldn't be activated. Reload to continue. Reference: ${requestId}` };
  }
  console.info("organization.create.completed", {
    requestId,
    stage: "dashboard_redirect",
    transactionOutcome: "committed",
  });
  redirect("/dashboard");
}

export async function switchOrg(formData: FormData): Promise<void> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const orgId = String(formData.get("orgId") ?? "");
  await setActiveOrg(user.id, orgId);
  revalidatePath("/dashboard", "layout");
  redirect("/dashboard");
}
