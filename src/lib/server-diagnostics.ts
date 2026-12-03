import { randomUUID } from "node:crypto";
import { headers } from "next/headers";

export async function getRequestCorrelationId(): Promise<string> {
  const requestHeaders = await headers();
  const vercelId = requestHeaders.get("x-vercel-id");
  return vercelId && /^[A-Za-z0-9:_-]{1,128}$/.test(vercelId)
    ? vercelId
    : randomUUID();
}

export function safeErrorDetails(error: unknown): {
  errorCategory: string;
  databaseCode?: string;
} {
  let current: unknown = error;
  let databaseCode: string | undefined;
  let errorType = "unknown";

  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) errorType = current.name;
    if (typeof current === "object") {
      const candidate = current as { code?: unknown; cause?: unknown };
      if (typeof candidate.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code)) {
        databaseCode = candidate.code;
        break;
      }
      current = candidate.cause;
    } else {
      break;
    }
  }

  const errorCategory = databaseCode === "42P01" || databaseCode === "42703"
    ? "schema_mismatch"
    : databaseCode === "42501"
      ? "database_permission_denied"
      : databaseCode === "23505"
        ? "unique_constraint"
        : databaseCode === "23503"
          ? "foreign_key_constraint"
          : databaseCode === "23514"
            ? "check_constraint"
            : databaseCode?.startsWith("08")
              ? "database_connection"
              : databaseCode
                ? "database_error"
                : errorType === "unknown"
                  ? "unknown_error"
                  : "application_error";

  return { errorCategory, ...(databaseCode ? { databaseCode } : {}) };
}
