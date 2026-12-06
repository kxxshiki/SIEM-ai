import { Activity, Ban, BarChart3, ChevronRight, FileClock, Inbox, Link2, List, Mail, MapPin, ScanSearch, ShieldAlert } from "lucide-react";
import { NavLink, Navigate, useLocation, useOutletContext } from "react-router-dom";
import type { useSpamAlerts } from "@/components/SpamAlertNotice";
import { formatDateTime } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const sections = [
  { id: "overview", label: "Spam Overview", icon: Activity },
  { id: "email-monitoring", label: "Email Monitoring", icon: Mail },
  { id: "spam-analysis", label: "Spam Analysis", icon: ScanSearch },
  { id: "ip-tracking", label: "IP Address Tracking", icon: MapPin },
  { id: "spam-logs", label: "Spam Logs", icon: List },
  { id: "spam-alerts", label: "Spam Alerts", icon: ShieldAlert },
  { id: "url-analysis", label: "URL Analysis", icon: Link2 },
  { id: "blocked-senders", label: "Blocked Sender List", icon: Ban },
  { id: "spam-analytics", label: "Spam Analytics", icon: BarChart3 },
  { id: "reports", label: "Reports & History", icon: FileClock },
];

const sectionDescriptions: Record<string, string> = {
  overview: "Spam metrics, trends, and recent activity will appear here when real spam events are available.",
  "email-monitoring": "Monitored email events will appear here after spam data is ingested.",
  "spam-analysis": "Spam classifications and detection signals will appear here when there are events to analyze.",
  "ip-tracking": "IP addresses identified in spam events will appear here.",
  "spam-logs": "Spam detection logs will appear here after data is ingested.",
  "spam-alerts": "Unresolved spam alerts will appear here when they are generated.",
  "url-analysis": "URLs found in spam events will appear here.",
  "blocked-senders": "Blocked senders will appear here when sender data is available.",
  "spam-analytics": "Spam analytics and charts will appear here when enough real data is available.",
  reports: "Generated spam reports will appear here when report data is available.",
};

function EmptyState({ section }: { section: string }) {
  return (
    <Card className="border-dashed shadow-none">
      <CardContent className="flex min-h-72 flex-col items-center justify-center p-8 text-center">
        <div className="mb-4 rounded-2xl bg-primary/10 p-4 text-primary"><Inbox size={25} aria-hidden="true" /></div>
        <h2 className="text-base font-semibold">No spam data yet</h2>
        <p className="mt-2 max-w-lg text-sm text-muted-foreground">
          {sectionDescriptions[section] ?? sectionDescriptions.overview}
        </p>
        <p className="mt-3 text-xs text-muted-foreground">
          Upload spam log files or connect a live spam log source to populate this section.
        </p>
      </CardContent>
    </Card>
  );
}

function OverviewSections() {
  return (
    <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
      {sections.filter((section) => section.id !== "overview").map(({ id, label, icon: Icon }) => (
        <NavLink key={id} to={`/spam/${id}`} className="block rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Card className="h-full min-h-40 shadow-none transition-colors hover:border-primary/40">
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-sm"><Icon size={15} className="text-primary" />{label}</CardTitle>
            </CardHeader>
            <CardContent className="flex min-h-20 items-center justify-center text-xs text-muted-foreground">
              No data yet
            </CardContent>
          </Card>
        </NavLink>
      ))}
    </div>
  );
}

export default function Spam() {
  const location = useLocation();
  const spam = useOutletContext<ReturnType<typeof useSpamAlerts> | undefined>();
  const selectedAlert = new URLSearchParams(location.search).get("alert");
  const path = location.pathname.replace(/\/$/, "");
  if (path === "/spam") return <Navigate to="/spam/overview" replace />;

  const requestedSection = path.split("/").at(-1) ?? "overview";
  const section = sections.some((item) => item.id === requestedSection) ? requestedSection : "overview";
  const title = sections.find((item) => item.id === section)?.label ?? "Spam Overview";

  return (
    <div className="spam-workspace min-h-[calc(100vh-3.5rem)]">
      <div className="border-b bg-card/80 px-4 py-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Security</span><ChevronRight size={13} /><span className="text-primary">Spam protection</span>
        </div>
        <h1 className="mt-1 text-xl font-bold tracking-tight">{title}</h1>
      </div>
      <div className="grid min-h-[calc(100vh-8rem)] lg:grid-cols-[220px_minmax(0,1fr)]">
        <aside className="border-b bg-card/50 p-3 lg:border-b-0 lg:border-r">
          <p className="px-3 pb-2 pt-1 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Spam security</p>
          <nav className="flex gap-1 overflow-x-auto lg:flex-col lg:overflow-visible" aria-label="Spam sections">
            {sections.map(({ id, label, icon: Icon }) => (
              <NavLink
                key={id}
                to={`/spam/${id}`}
                className={({ isActive }) => cn(
                  "flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2.5 text-xs transition-colors",
                  isActive ? "bg-primary/10 font-semibold text-primary" : "text-muted-foreground hover:bg-accent hover:text-foreground"
                )}
              >
                <Icon size={15} aria-hidden="true" /><span>{label}</span>
              </NavLink>
            ))}
          </nav>
        </aside>
        <main className="min-w-0 p-4 sm:p-6">
          {section === "overview" ? <OverviewSections /> : section === "spam-alerts" && spam?.alerts.length ? (
            <ul aria-label="Open spam alerts" className="space-y-3">
              {spam.alerts.map((alert) => (
                <li key={alert.id}>
                  <Card className={cn("bg-card/90", String(alert.id) === selectedAlert && "border-amber-400/70 ring-1 ring-amber-400/30")}>
                    <CardHeader className="pb-2">
                      <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
                        <span>{alert.alert_type} <span className="text-sm font-normal text-muted-foreground">#{alert.id}</span></span>
                        <span className="rounded-full bg-amber-500/15 px-2 py-1 text-xs capitalize text-amber-300">{alert.severity}</span>
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2 text-sm">
                      {alert.description && <p>{alert.description}</p>}
                      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <time dateTime={alert.created_at}>{formatDateTime(alert.created_at)}</time>
                        {alert.ip_address && <span>Source IP {alert.ip_address}</span>}
                        <span>{alert.status.replace(/_/g, " ")}</span>
                      </p>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          ) : section === "spam-alerts" && (spam?.loading || spam?.error) ? (
            <p role={spam.error ? "alert" : "status"}>{spam.error ? "Could not load spam alerts." : "Loading spam alerts…"}</p>
          ) : <EmptyState section={section} />}
        </main>
      </div>
    </div>
  );
}
