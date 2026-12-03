"use server";

import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { users } from "@/db/schema";
import { authenticatePassword } from "@/lib/services/authentication";
import { getRequestCorrelationId, safeErrorDetails } from "@/lib/server-diagnostics";
import {
  hashPassword,
  createSession,
  setSessionCookie,
  signOut as doSignOut,
} from "@/lib/auth";

const credentials = z.object({
  email: z.string().trim().email("Enter a valid email"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  name: z.string().optional(),
});

export type FormState = { error?: string } | undefined;

// Only allow relative in-app redirects, never an attacker-supplied absolute URL.
function safeNext(value: FormDataEntryValue | null): string | null {
  const s = typeof value === "string" ? value : "";
  return s.startsWith("/") && !s.startsWith("//") ? s : null;
}

export async function signUp(_prev: FormState, formData: FormData): Promise<FormState> {
  const parsed = credentials.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
    name: formData.get("name"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const requestId = await getRequestCorrelationId();
  const email = parsed.data.email.toLowerCase();
  let stage = "user_lookup";
  try {
    const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (existing.length > 0) return { error: "An account with that email already exists" };

    stage = "password_hash";
    const passwordHash = hashPassword(parsed.data.password);
    stage = "user_insert";
    const [user] = await db
      .insert(users)
      .values({ email, passwordHash, name: parsed.data.name || null })
      .returning({ id: users.id });

    stage = "session_insert";
    const token = await createSession(user.id);
    stage = "session_cookie";
    await setSessionCookie(token);
  } catch (error) {
    const details = safeErrorDetails(error);
    console.error("auth.signup.failed", {
      requestId,
      stage,
      outcome: "failed",
      ...details,
    });
    if (details.databaseCode === "23505") {
      return { error: "An account with that email already exists" };
    }
    if (stage === "session_insert" || stage === "session_cookie") {
      return { error: `Your account may have been created, but sign-in could not finish. Try signing in. Reference: ${requestId}` };
    }
    return { error: `We couldn't complete sign-up. Please try again. Reference: ${requestId}` };
  }
  console.info("auth.signup.completed", { requestId, stage: "session_cookie", outcome: "success" });
  redirect(safeNext(formData.get("next")) ?? "/onboarding");
}

export async function signIn(_prev: FormState, formData: FormData): Promise<FormState> {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!email || !password) return { error: "Email and password are required" };

  const result = await authenticatePassword(email, password);
  // Same generic message whether the email is unknown or the password is wrong,
  // so the form doesn't reveal which emails have accounts.
  if (result.status === "invalid_credentials") {
    return { error: "Invalid email or password" };
  }
  if (result.status === "unavailable") {
    return { error: "Sign-in is temporarily unavailable. Please try again." };
  }
  const token = await createSession(result.userId);
  await setSessionCookie(token);
  redirect(safeNext(formData.get("next")) ?? "/dashboard");
}

export async function signOut(): Promise<void> {
  await doSignOut();
  redirect("/login");
}
