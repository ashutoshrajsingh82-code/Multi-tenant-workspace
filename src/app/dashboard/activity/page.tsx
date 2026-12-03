import { redirect } from "next/navigation";
import Link from "next/link";
import { requireContext } from "@/lib/context";
import { listAuditLogs, type AuditFilters } from "@/lib/services/audit";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function one(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && value.length <= 200 ? value : undefined;
}

function description(action: string, metadata: Record<string, unknown>): string {
  const name = typeof metadata.name === "string" ? ` “${metadata.name}”` : "";
  const email = typeof metadata.email === "string" ? ` ${metadata.email}` : "";
  switch (action) {
    case "organization.created": return `created the organization${name}`;
    case "project.created": return `created project${name}`;
    case "project.deleted": return `deleted project${name}`;
    case "member.invited": return `invited${email}`;
    case "invitation.accepted": return "accepted an invitation";
    case "member.removed": return "removed a member";
    case "member.role_changed": return `changed a member’s role to ${String(metadata.role ?? "unknown")}`;
    case "subscription.upgraded": return `upgraded the subscription to ${String(metadata.toPlan ?? "a paid plan")}`;
    case "subscription.downgraded": return `changed the subscription to ${String(metadata.toPlan ?? "a lower plan")}`;
    case "subscription.cancelled": return "cancelled the subscription";
    default: return action.replace(/[._]/g, " ");
  }
}

export default async function ActivityPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireContext();
  if (ctx.role === "member") redirect("/dashboard");
  const params = await searchParams;
  const filters: AuditFilters = {
    action: one(params.action), resourceType: one(params.resource), actor: one(params.actor),
    from: one(params.from), to: one(params.to), search: one(params.search), before: one(params.before),
  };
  const { rows, nextCursor } = await listAuditLogs(ctx, filters);
  const query = new URLSearchParams();
  if (filters.action) query.set("action", filters.action);
  if (filters.resourceType) query.set("resource", filters.resourceType);
  if (filters.actor) query.set("actor", filters.actor);
  if (filters.from) query.set("from", filters.from);
  if (filters.to) query.set("to", filters.to);
  if (filters.search) query.set("search", filters.search);

  return <div>
    <div className="mb-6">
      <h1 className="text-2xl font-semibold">Organization activity</h1>
      <p className="text-muted text-sm mt-1">A chronological record of organization changes.</p>
    </div>
    <form method="get" className="card p-4 mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <label className="text-sm">Action<input className="input mt-1" name="action" placeholder="member.role_changed" defaultValue={filters.action} /></label>
      <label className="text-sm">Resource type<input className="input mt-1" name="resource" placeholder="project" defaultValue={filters.resourceType} /></label>
      <label className="text-sm">Actor<input className="input mt-1" name="actor" placeholder="Name, email, or user ID" defaultValue={filters.actor} /></label>
      <label className="text-sm">From<input className="input mt-1" name="from" type="date" defaultValue={filters.from} /></label>
      <label className="text-sm">To<input className="input mt-1" name="to" type="date" defaultValue={filters.to} /></label>
      <label className="text-sm">Resource search<input className="input mt-1" name="search" placeholder="Name or identifier" defaultValue={filters.search} /></label>
      <div className="flex gap-3 items-center"><button className="btn-primary" type="submit">Filter</button><Link className="text-sm text-primary" href="/dashboard/activity">Clear</Link></div>
    </form>
    {rows.length === 0 ? <div className="card p-8 text-center text-sm text-muted">No activity matches these filters.</div> : <ol className="space-y-2">
      {rows.map(({ log, actorName, actorEmail }) => <li key={log.id} className="card p-4">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
          <div><p className="text-sm"><span className="font-medium">{actorName ?? actorEmail ?? "System"}</span> {description(log.action, log.metadata)}</p>
            <p className="text-xs text-muted mt-1">{log.resourceType}{log.resourceId ? ` · ${log.resourceId}` : ""} · {log.action}</p>
            {Object.keys(log.metadata).length > 0 && <p className="text-xs text-muted mt-2">{Object.entries(log.metadata).map(([key, value]) => `${key}: ${String(value)}`).join(" · ")}</p>}
          </div><time className="text-xs text-muted whitespace-nowrap" dateTime={log.createdAt.toISOString()}>{log.createdAt.toLocaleString()}</time>
        </div>
      </li>)}
    </ol>}
    {nextCursor && <div className="mt-5 flex justify-end"><Link className="btn-ghost" href={`/dashboard/activity?${query.toString()}${query.size ? "&" : ""}before=${encodeURIComponent(nextCursor)}`}>Older activity</Link></div>}
  </div>;
}
