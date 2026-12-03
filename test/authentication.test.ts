import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, client } from "@/db";
import { users } from "@/db/schema";
import { createSession, hashPassword, validateSessionToken } from "@/lib/auth";
import { authenticatePassword } from "@/lib/services/authentication";

let existingUserId: string;
const newUserIds: string[] = [];
const existingEmail = `existing-${Date.now()}@example.test`;
const existingPassword = "Existing-account-password!";

before(async () => {
  const [user] = await db.insert(users).values({ email: existingEmail, passwordHash: hashPassword(existingPassword) }).returning({ id: users.id });
  existingUserId = user.id;
});

after(async () => {
  await db.delete(users).where(eq(users.id, existingUserId));
  for (const id of newUserIds) await db.delete(users).where(eq(users.id, id));
  await client.end();
});

test("existing account login normalizes email whitespace and case", async () => {
  const result = await authenticatePassword(`  ${existingEmail.toUpperCase()}  `, existingPassword);
  assert.deepEqual(result, { status: "authenticated", userId: existingUserId });
  const token = await createSession(result.userId);
  assert.equal((await validateSessionToken(token))?.id, existingUserId);
});

test("a newly registered account can log in with its stored scrypt hash", async () => {
  const email = `new-${Date.now()}@example.test`;
  const password = "New-account-password!";
  const [user] = await db.insert(users).values({ email, passwordHash: hashPassword(password) }).returning({ id: users.id });
  newUserIds.push(user.id);

  const result = await authenticatePassword(email, password);
  assert.deepEqual(result, { status: "authenticated", userId: user.id });
  const token = await createSession(result.userId);
  assert.equal((await validateSessionToken(token))?.id, user.id);
});

test("unknown users and wrong passwords stay generic and log no identifying data", async () => {
  const previousWarn = console.warn;
  const entries: unknown[][] = [];
  console.warn = (...args: unknown[]) => { entries.push(args); };
  try {
    assert.deepEqual(await authenticatePassword(existingEmail, "wrong-password"), { status: "invalid_credentials" });
    assert.deepEqual(await authenticatePassword(`missing-${Date.now()}@example.test`, "wrong-password"), { status: "invalid_credentials" });
  } finally {
    console.warn = previousWarn;
  }
  const diagnostic = JSON.stringify(entries);
  assert.ok(!diagnostic.includes(existingEmail));
  assert.ok(!diagnostic.includes("wrong-password"));
  assert.ok(!diagnostic.includes(existingPassword));
});
