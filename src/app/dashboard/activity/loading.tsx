export default function ActivityLoading() {
  return <div aria-label="Loading organization activity" className="space-y-3 animate-pulse">
    <div className="h-8 w-64 rounded bg-border" />
    <div className="h-28 rounded-xl bg-border" />
    {[0, 1, 2, 3].map((item) => <div key={item} className="h-20 rounded-xl bg-border" />)}
  </div>;
}
