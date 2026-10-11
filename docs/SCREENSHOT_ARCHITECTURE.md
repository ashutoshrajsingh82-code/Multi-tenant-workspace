# Screenshot Architecture Implementation Map

This document maps the original multi-tenant architecture specification to this starter's existing implementation. The project already has substantial working foundations; do not replace them wholesale.

## Architecture

```text
Browser / API request
        |
        v
Session authentication (src/lib/auth.ts)
        |
        v
Resolve membership and authorize active organization (src/lib/context.ts, src/lib/rbac.ts)
        |
        v
Tenant-scoped transaction (src/db/rls.ts: withOrg)
        |  SET LOCAL via set_config('app.current_org', orgId, true)
        v
PostgreSQL RLS policies (src/db/migrate.sql)
        |
        v
Only rows for the selected organization are visible/writable
```

The membership lookup is the control plane: it must verify that the authenticated user belongs to the requested organization before `withOrg` is called. The RLS-protected data plane is scoped to the chosen organization. Do not treat a client-supplied organization ID as proof of membership.

## Screenshot table mapping

The starter uses established names that differ from the screenshot. These are semantic equivalents; retaining them avoids breaking the existing application code.

| Screenshot concept | Existing implementation | Status / notes |
|---|---|---|
| `tenants` | `organizations` | Tenant/workspace record, unique slug, cached plan, Stripe customer reference. |
| `users` | `users` | Global user identity and password hash. |
| `memberships` | `memberships` | User-to-organization relation with `owner`, `admin`, or `member` role. |
| `invites` | `invitations` | Organization-scoped, unique token, expiry and acceptance timestamp; protected by RLS. |
| `subscriptions` | `subscriptions` | Organization billing state and Stripe references; protected by RLS. |
| `webhook_events` | `processed_webhook_events` | Event ID primary key supports webhook deduplication. Existing service applies the event and records deduplication transactionally. |
| Tenant data / RLS | `projects` plus `invitations` and `subscriptions` | RLS enabled and forced; app connects through non-superuser `app_user`. |

`users`, `sessions`, `organizations`, and `memberships` form the control plane. They are not currently RLS-protected because authentication and workspace switching need cross-organization membership lookups. Access to these tables must therefore stay behind authenticated server-side services and explicit authorization checks.

## Main API/workflow equivalents

The project uses Next.js Server Actions rather than a separate Express REST API. Keep this convention unless a dedicated HTTP API is an explicit requirement.

- Create workspace and initial owner: `src/app/actions/org.ts`
- Login/signup/session: `src/app/actions/auth.ts`, `src/lib/auth.ts`
- Invite, accept, change role, remove member: `src/app/actions/members.ts`, `src/app/invite/[token]/page.tsx`
- Billing and Stripe webhook: `src/app/actions/billing.ts`, `src/lib/services/webhook.ts`, `src/lib/stripe.ts`
- Tenant-scoped project data and plan limits: `src/app/actions/projects.ts`, `src/lib/services/projects.ts`

## Security invariants to preserve

1. Never connect application queries using the schema owner or a PostgreSQL superuser. The runtime `DATABASE_URL` must use the restricted `app_user` role.
2. Every data-plane operation must run inside `withOrg` after a server-side membership/authorization check.
3. Keep RLS policies fail-closed when `app.current_org` is absent. Do not remove `NULLIF(current_setting(...), '')` handling.
4. Validate roles server-side. Public signup must never accept a caller-chosen privileged role.
5. Invitation tokens must be cryptographically random, expire, be single-use, and be accepted transactionally with membership creation.
6. A tenant must never lose its last owner. Test role changes and member removal for this invariant.
7. Webhook deduplication and its database side effect must commit in the same transaction. Verify Stripe signatures when Stripe mode is enabled.
8. Do not expose secrets, session tokens, invitation tokens, password hashes, or full payment payloads in logs.
9. Test cross-tenant reads, writes, direct-ID access, missing tenant context, concurrent limit enforcement, and duplicate webhook delivery against a real PostgreSQL instance using the restricted app role.
10. Before public deployment, replace all development secrets and passwords, configure production TLS/hosting, and review dependencies and authorization logic.

## Local verification

Requires Node.js 22+ and PostgreSQL 16+ (or Docker Desktop).

```bash
npm install
# Copy .env.example to .env.local and replace development secrets for any non-local use.
npm run migrate
npm run seed
npm run typecheck
npm test
npm run build
```

The test suite requires a reachable PostgreSQL database configured in `.env.local`; a test result has not been claimed merely because the files exist. For an isolated local environment, Docker Compose is also available:

```bash
docker compose up --build
```

## Public GitHub publication checklist

- Create a **new public repository** in your GitHub account; do not overwrite the upstream author's repository.
- Review the upstream license and preserve its `LICENSE` and attribution.
- Do not commit `.env.local`, real credentials, production database dumps, customer data, or Stripe secrets. `.env*` is ignored except `.env.example`.
- Rotate any credential that was ever committed, even if the commit was later amended.
- Push to your new repository and enable branch protection / CI before accepting contributions.
