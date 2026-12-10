import { AreaPlot } from "@/components/ui/ChartPlot";
import { chartHeat, CHART_AXIS, CHART_GRID, CHART_COLORS, chartArea, chartGradients, useChartTheme } from "@/components/ui/chartTheme";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Clock3, Eye, MessageSquare, Search, Star } from "lucide-react";
import { Area, CartesianGrid, ResponsiveContainer, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { TimeRangeSelect, type TimeRange } from "@/components/TimeRangeSelect";
import { Input } from "@/components/ui/input";
import { api, getErrorMessage } from "@/lib/api";
import { invalidateCachedQueries, useCachedQuery } from "@/lib/queryCache";
import { cn, formatDateTime } from "@/lib/utils";

const statuses = { pending: "Pending review", in_progress: "In progress", resolved: "Resolved" } as const;
const priorities = { low: "Low", medium: "Medium", high: "High" } as const;
type Status = keyof typeof statuses;
type Priority = keyof typeof priorities;
interface FeedbackRecord {
  id: number;
  username: string;
  email: string;
  category: string;
  reason: string;
  rating: number;
  priority: Priority;
  status: Status;
  created_at: string;
}
interface Review {
  id: number;
  feedback_id: number;
  actor: string;
  status: Status;
  priority: Priority;
  note: string | null;
  created_at: string;
}
interface FeedbackPage {
  records: FeedbackRecord[];
  total: number;
  has_feedback: boolean;
  counts: Partial<Record<Status, number>>;
  average_rating: number | null;
  average_resolution_days: number | null;
  categories: { name: string; count: number }[];
  rating_trend: { date: string; value: number }[];
  history: Review[];
}

const pageSize = 25;
const cachePrefix = "admin-feedback:";
const statusTone = { pending: "bg-amber-500/15 text-amber-300", in_progress: "bg-sky-500/15 text-sky-300", resolved: "bg-emerald-500/15 text-emerald-300" };
const priorityTone = { low: "bg-muted text-muted-foreground", medium: "bg-amber-500/15 text-amber-300", high: "bg-rose-500/15 text-rose-300" };
const panelClass = "min-w-0 rounded-2xl border border-border bg-card p-5 shadow-lg shadow-primary/5";
const fieldClass = "h-10 w-full rounded-lg border border-input bg-card px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className={panelClass}><h2 className="mb-4 text-base font-semibold">{title}</h2>{children}</section>;
}

function StatusBadge({ status }: { status: Status }) {
  return <span className={cn("inline-flex whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold", statusTone[status])}>{statuses[status]}</span>;
}

export default function AdminFeedback() {
  const chart = useChartTheme(false);
  const [status, setStatus] = useState<Status | "">("");
  const [category, setCategory] = useState("");
  const [range, setRange] = useState<TimeRange>("24h");
  const [draftSearch, setDraftSearch] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<FeedbackRecord | null>(null);
  const [note, setNote] = useState("");
  const [response, setResponse] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const reviewRef = useRef<HTMLDivElement>(null);
  const selectedId = selected?.id;
  useEffect(() => {
    if (selectedId !== undefined) {
      reviewRef.current?.focus({ preventScroll: true });
      reviewRef.current?.scrollIntoView?.({ block: "start" });
    }
  }, [selectedId]);
  const { data, error, refresh } = useCachedQuery(
    cachePrefix + JSON.stringify([range, status, category, search, page]),
    async (_fresh, signal) => (await api.get<FeedbackPage>("/feedback/admin", { params: {
      time_range: range, status: status || undefined, category: category || undefined, search, offset: page * pageSize, limit: pageSize,
    }, signal })).data,
    { pollMs: 3000 },
  );
  const total = data ? Object.values(data.counts).reduce((sum, count) => sum + count, 0) : undefined;
  const pageCount = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));
  useEffect(() => {
    if (data && page >= pageCount) setPage(pageCount - 1);
  }, [data, page, pageCount]);

  async function saveReview(event: FormEvent) {
    event.preventDefault();
    if (!selected || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      await api.patch(`/feedback/admin/${selected.id}`, { status: selected.status, priority: selected.priority, note, ...(response.trim() ? { response } : {}) });
      invalidateCachedQueries(cachePrefix);
      setSelected(null);
      await refresh();
    } catch (err) {
      setSaveError(getErrorMessage(err, "Could not save the feedback review."));
    } finally {
      setSaving(false);
    }
  }

  return <div className="space-y-5">
    <header>
      <p className="text-sm font-medium text-brand-purple">Admin Portal</p>
      <h1 className="mt-1 text-2xl font-bold tracking-tight sm:text-3xl">Feedback Management</h1>
    </header>
    {Boolean(error) && <p role="alert" className="rounded-xl border border-rose-400/25 bg-rose-500/10 p-3 text-sm text-rose-300">
      Could not load feedback. <button type="button" className="font-semibold underline" onClick={() => void refresh()}>Try again</button>
    </p>}
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Panel title="Feedback Overview">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {[
            ["Total feedback", total],
            ["Pending review", data && (data.counts.pending ?? 0)],
            ["In progress", data && (data.counts.in_progress ?? 0)],
            ["Resolved", data && (data.counts.resolved ?? 0)],
            ["Average rating", data?.average_rating == null ? undefined : `${data.average_rating.toFixed(1)} / 5`],
          ].map(([label, value]) => <div key={label} className="rounded-2xl border border-border bg-card p-3">
            <dt className="text-sm text-muted-foreground">{label}</dt><dd className="mt-1 text-xl font-semibold tabular-nums">{value ?? "—"}</dd>
          </div>)}
        </dl>
      </Panel>

      <Panel title="Filter Feedback">
        <form onSubmit={(event) => { event.preventDefault(); setPage(0); setSearch(draftSearch.trim()); }}
              className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1.5 text-sm font-medium">Time range
            <TimeRangeSelect label="Feedback time range" includeMonth className={fieldClass} value={range}
              onChange={(value) => { setPage(0); setCategory(""); setRange(value); }} />
          </label>
          <label className="space-y-1.5 text-sm font-medium">Status
            <select className={fieldClass} value={status} onChange={(event) => { setPage(0); setStatus(event.target.value as Status | ""); }}>
              <option value="">All statuses</option>
              {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label className="space-y-1.5 text-sm font-medium">Category
            <select className={fieldClass} value={category} onChange={(event) => { setPage(0); setCategory(event.target.value); }}>
              <option value="">All categories</option>
              {data?.categories.map((item) => <option key={item.name}>{item.name}</option>)}
            </select>
          </label>
          <div className="flex items-end gap-2 sm:col-span-2">
            <label className="min-w-0 flex-1 space-y-1.5 text-sm font-medium">Search feedback
              <Input value={draftSearch} onChange={(event) => setDraftSearch(event.target.value)} maxLength={160} placeholder="Name, email, or feedback text" />
            </label>
            <Button type="submit" variant="outline"><Search size={16} aria-hidden="true" /> Search</Button>
          </div>
        </form>
      </Panel>

      <Panel title="Feedback Analytics">
        <div className="grid gap-5 sm:grid-cols-2">
          <div className="min-w-0">
            <h3 className="mb-3 text-sm font-medium">Feedback by category</h3>
            <ul className="space-y-3">
              {data?.categories.map(({ name, count }) => <li key={name}>
                <span className="mb-1 flex justify-between gap-2 text-xs"><span>{name}</span><span className="text-muted-foreground">{count}</span></span>
                <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full motion-safe:transition-[width]" style={{ ...chartHeat(CHART_COLORS.purple), width: `${100 * count / (total || 1)}%` }} />
                </div>
              </li>)}
              {!data?.categories.length && <li className="text-sm text-muted-foreground">No submissions yet.</li>}
            </ul>
          </div>
          <div className="min-w-0">
            <h3 className="mb-3 text-sm font-medium">Average rating in selected period</h3>
            {data?.rating_trend.length ? <div className="h-36" role="img" aria-label="Average feedback rating by time bucket, out of five">
              <ResponsiveContainer width="100%" height="100%">
                <AreaPlot data={data.rating_trend} margin={{ top: 8, right: 10, left: -26, bottom: 0 }}>{chartGradients(chart.id + "-ratings", [CHART_COLORS.green])}
                  <CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="date" tickFormatter={(date: string) => range === "24h" ? date.slice(11, 16) : range === "all" ? date.slice(0, 7) : date.slice(5, 10)} tick={{ ...CHART_AXIS, fontSize: 10 }} />
                  <YAxis domain={[1, 5]} allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} />
                  <Area dataKey="value" name="Average rating" {...chartArea(chart.id + "-ratings", CHART_COLORS.green)} {...chart.animation} />
                </AreaPlot>
              </ResponsiveContainer>
            </div> : <p className="text-sm text-muted-foreground">No recent ratings.</p>}
          </div>
        </div>
      </Panel>

      <Panel title="Response & Resolution History">
        <div className="mb-3 flex items-center gap-2 text-sm text-muted-foreground"><Clock3 size={16} aria-hidden="true" />
          Average resolution time
          <strong className="text-foreground">{data?.average_resolution_days == null ? "—" : `${data.average_resolution_days.toFixed(1)} days`}</strong>
        </div>
        {data?.history.length ? <ul className="max-h-48 divide-y divide-border/80 overflow-y-auto">
          {data.history.map((entry) => <li className="py-2 text-sm" key={entry.id}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">#{entry.feedback_id} · {entry.actor}</span>
              <StatusBadge status={entry.status} />
              <time className="text-xs text-muted-foreground">{formatDateTime(entry.created_at)}</time>
            </div>
            {entry.note && <p className="mt-1 break-words text-sm text-muted-foreground">{entry.note}</p>}
          </li>)}
        </ul> : <p className="text-sm text-muted-foreground">No reviews have been recorded.</p>}
      </Panel>
    </div>

    {selected && <div ref={reviewRef} tabIndex={-1} className="scroll-mt-20"><Panel title={`Review feedback #${selected.id}`}>
      <form onSubmit={(event) => void saveReview(event)} className="space-y-4">
        <div><p className="text-sm text-muted-foreground">{selected.username} · {selected.email} · {selected.category}</p>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm">{selected.reason}</p></div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1.5 text-sm">Review status
            <select value={selected.status} disabled={saving} className={fieldClass} onChange={(event) => setSelected({ ...selected, status: event.target.value as Status })}>
              {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label className="space-y-1.5 text-sm">Priority
            <select value={selected.priority} disabled={saving} className={fieldClass} onChange={(event) => setSelected({ ...selected, priority: event.target.value as Priority })}>
              {Object.entries(priorities).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
        </div>
        <label className="block space-y-1.5 text-sm">Internal response or resolution note
          <textarea value={note} onChange={(event) => setNote(event.target.value)} disabled={saving} maxLength={4000} rows={3} className={cn(fieldClass, "h-auto resize-y py-2")} />
        </label>
        <label className="block space-y-1.5 text-sm">Response to user
          <textarea value={response} onChange={(event) => setResponse(event.target.value)} disabled={saving}
            maxLength={4000} rows={3} className={cn(fieldClass, "h-auto resize-y py-2")} />
        </label>
        {saveError && <p role="alert" className="text-sm text-rose-300">{saveError}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={saving} onClick={() => setSelected(null)}>Cancel</Button>
          <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save review"}</Button>
        </div>
      </form>
    </Panel></div>}

    <Panel title="Feedback Records">
      <div className="overflow-x-auto">
        <table aria-label="Feedback records" className="w-full min-w-[56rem] text-left text-sm">
          <thead className="border-b border-border text-xs text-muted-foreground">
            <tr>{["ID", "Submitted by", "Category", "Feedback", "Rating", "Priority", "Submitted", "Status", "Action"].map((label) =>
              <th key={label} scope="col" className="py-3 pr-4 font-semibold">{label}</th>,
            )}</tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {data?.records.map((record) => <tr key={record.id} className="hover:bg-accent">
              <td className="py-3 pr-4 text-muted-foreground">#{record.id}</td>
              <td className="py-3 pr-4"><p className="font-medium">{record.username}</p><p className="text-xs text-muted-foreground">{record.email}</p></td>
              <td className="py-3 pr-4">{record.category}</td>
              <td className="py-3 pr-4"><p className="line-clamp-2 min-w-40 max-w-xs break-words">{record.reason}</p></td>
              <td className="whitespace-nowrap py-3 pr-4"><span className="inline-flex items-center gap-1"><Star size={13} aria-hidden="true" className="fill-amber-300 text-amber-300" />{record.rating}/5</span></td>
              <td className="py-3 pr-4"><span className={cn("rounded-full px-2.5 py-1 text-xs font-semibold", priorityTone[record.priority])}>{priorities[record.priority]}</span></td>
              <td className="whitespace-nowrap py-3 pr-4 text-muted-foreground">{formatDateTime(record.created_at)}</td>
              <td className="py-3 pr-4"><StatusBadge status={record.status} /></td>
              <td className="py-3"><Button type="button" size="sm" variant="outline" aria-label={`Review feedback ${record.id}`} disabled={saving}
                onClick={() => { setSelected(record); setNote(""); setResponse(""); setSaveError(""); }}><Eye size={15} aria-hidden="true" /> Review</Button></td>
            </tr>)}
            {!data?.records.length && <tr><td colSpan={9} className="py-10 text-center text-muted-foreground">
              {error ? "Feedback records are unavailable." : data ? (data.has_feedback === false ? "No feedback received yet" : "No feedback matches these filters.") : "Loading feedback…"}
            </td></tr>}
          </tbody>
        </table>
      </div>
      {data && pageCount > 1 && <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
        <p className="text-sm text-muted-foreground">Page {page + 1} of {pageCount} · {data.total} records</p>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((value) => value - 1)}><ArrowLeft size={14} /> Previous</Button>
          <Button variant="outline" size="sm" disabled={page + 1 >= pageCount} onClick={() => setPage((value) => value + 1)}>Next <ArrowRight size={14} /></Button>
        </div>
      </div>}
    </Panel>
  </div>;
}
