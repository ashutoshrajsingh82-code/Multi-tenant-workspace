import { eq } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { verifyPassword } from "../auth";

export type PasswordAuthenticationResult =
  | { status: "authenticated"; userId: string }
  | { status: "invalid_credentials" }
  | { status: "unavailable" };

/** Authenticate without logging credentials, hashes, or identifying user data. */
export async function authenticatePassword(
  submittedEmail: string,
  password: string,
): Promise<PasswordAuthenticationResult> {
  const email = submittedEmail.trim().toLowerCase();
  let user: { id: string; passwordHash: string } | undefined;

  try {
    [user] = await db
      .select({ id: users.id, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
  } catch (error) {
    console.error("auth.login", {
      outcome: "database_error",
      errorType: error instanceof Error ? error.name : "unknown",
    });
    return { status: "unavailable" };
  }

  if (!user) {
    console.warn("auth.login", { outcome: "user_not_found" });
    return { status: "invalid_credentials" };
  }

  try {
    if (!verifyPassword(password, user.passwordHash)) {
      console.warn("auth.login", { outcome: "password_mismatch" });
      return { status: "invalid_credentials" };
    }
  } catch (error) {
    console.error("auth.login", {
      outcome: "password_verification_error",
      errorType: error instanceof Error ? error.name : "unknown",
    });
    return { status: "unavailable" };
  }

  return { status: "authenticated", userId: user.id };
}
