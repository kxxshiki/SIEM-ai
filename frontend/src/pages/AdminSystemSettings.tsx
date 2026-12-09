import { useCallback, useEffect, useState } from "react";
import {
  Activity, AlertTriangle, CheckCircle2, Clock3, ExternalLink,
  LockKeyhole, RefreshCw, Server, ShieldCheck, SlidersHorizontal,
  Sparkles, UploadCloud, XCircle,
} from "lucide-react";
import { Link } from "react-router-dom";
import { api, getErrorMessage } from "@/lib/api";
import { usePageRefresh } from "@/lib/pageRefresh";

type HealthStatus = { status: string };
type AIStatus = { provider?: string; status: string; model: string };
type CheckState = "checking" | "online" | "unavailable";

const card = "rounded-2xl border border-border bg-card";
const formats = ["CSV", "JSON", "JSONL", "TXT", "LOG", "SYSLOG"];

function SettingRow({ label, value, note }: { label: string; value: string; note?: string }) {
  return <div className="min-w-0"><p className="text-[11px] font-medium text-muted-foreground">{label}</p><div className="mt-1 rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground">{value}</div>{note && <p className="mt-1 text-[10px] leading-4 text-muted-foreground">{note}</p>}</div>;
}

function Section({ number, title, icon: Icon, children }: { number: string; title: string; icon: typeof Server; children: React.ReactNode }) {
  return <section className={`${card} p-4`}><header className="mb-4 flex items-center gap-2.5"><span className="grid h-7 w-7 place-items-center rounded-lg bg-sky-500/10 text-xs font-bold text-sky-300">{number}</span><Icon size={17} className="text-sky-300" /><h2 className="font-semibold">{title}</h2></header>{children}</section>;
}

function Status({ state, label }: { state: CheckState; label: string }) {
  const ok = state === "online";
  return <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${ok ? "text-emerald-300" : state === "checking" ? "text-amber-300" : "text-rose-300"}`}>{ok ? <CheckCircle2 size={14} /> : state === "checking" ? <RefreshCw size={13} className="animate-spin" /> : <XCircle size={14} />}{label}</span>;
}

export default function AdminSystemSettings() {
  const [apiState, setApiState] = useState<CheckState>("checking");
  const [aiState, setAiState] = useState<CheckState>("checking");
  const [provider, setProvider] = useState("?");
  const [model, setModel] = useState("Checking model status…");
  const [lastCheck, setLastCheck] = useState<Date | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setApiState("checking");
    setAiState("checking");
    setError("");
    const apiUrl = import.meta.env.VITE_API_URL ?? "http://localhost:8000/api/v1";
    const healthUrl = `${String(apiUrl).replace(/\/api\/v1\/?$/, "")}/health`;
    const [health, ai] = await Promise.allSettled([
      fetch(healthUrl, { headers: { Accept: "application/json" } }).then((response) => {
        if (!response.ok) throw new Error(`Health endpoint returned ${response.status}`);
        return response.json() as Promise<HealthStatus>;
      }),
      api.get<AIStatus>("/ai/health").then(({ data }) => data),
    ]);
    setApiState(health.status === "fulfilled" && health.value.status === "ok" ? "online" : "unavailable");
    if (ai.status === "fulfilled") {
      setAiState(ai.value.status === "configured" ? "online" : "unavailable");
      setProvider(ai.value.provider ?? "?");
      setModel(ai.value.model || "Model name not reported");
    } else {
      setAiState("unavailable");
      setModel("AI status is unavailable");
      setError(getErrorMessage(ai.reason, "AI configuration status could not be loaded."));
    }
    setLastCheck(new Date());
    return health.status === "fulfilled" && ai.status === "fulfilled";
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  usePageRefresh(refresh);

  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Browser default";
  const language = navigator.language || "Browser default";

  return <section className="space-y-4 text-foreground">
    <header className="flex flex-wrap items-start justify-between gap-3"><div><div className="flex items-center gap-2"><SlidersHorizontal size={20} className="text-sky-300" /><h1 className="text-2xl font-semibold tracking-tight">System Settings</h1></div><p className="mt-1 text-sm text-muted-foreground">Review SIEM service configuration, security controls, and runtime health</p></div><button type="button" onClick={() => void refresh()} className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground hover:border-sky-500/60"><RefreshCw size={15} />Refresh status</button></header>
    <p className="flex items-start gap-2 rounded-lg border border-sky-500/20 bg-sky-500/5 px-3 py-2.5 text-xs leading-5 text-sky-100/80"><AlertTriangle size={14} className="mt-0.5 shrink-0 text-sky-300" />Runtime configuration is managed by the backend deployment environment. This page reports current service status; changing server settings requires an authorized deployment configuration update.</p>
    {error && <p role="status" className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">{error}</p>}

    <Section number="1" title="General Settings" icon={Server}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><SettingRow label="System Name" value="SentinelSIEM" /><SettingRow label="System Description" value="Security event monitoring and response" /><SettingRow label="Browser Time Zone" value={timezone} note="Display preference from this browser; server timestamps remain authoritative." /><SettingRow label="Language" value={language} note="Browser locale. The interface currently uses English labels." /></div>
    </Section>

    <Section number="2" title="Security Settings" icon={LockKeyhole}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">Account Approval</p><p className="mt-1 flex items-center gap-2 text-sm text-emerald-300"><ShieldCheck size={15} />Required before login</p><p className="mt-1 text-[10px] text-muted-foreground">Pending accounts cannot sign in.</p></div><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">Role Based Access</p><p className="mt-1 text-sm text-foreground">Enforced by authenticated API routes</p><Link to="/admin/approvals" className="mt-1 inline-flex items-center gap-1 text-[10px] text-sky-300 hover:text-sky-200">Manage account approvals <ExternalLink size={10} /></Link></div><SettingRow label="Login Attempt Limits" value="Server-managed security policy" note="Values are not exposed through the current admin settings API." /><SettingRow label="Session Management" value="Available per account" note="Users can review and revoke their active sessions from Account Preference." /></div>
    </Section>

    <Section number="3" title="Log Management Settings" icon={UploadCloud}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><SettingRow label="Supported Log Formats" value={formats.join(", ")} /><SettingRow label="Retention Period" value="Not configured in admin UI" note="Retention policy is not exposed by the current backend." /><SettingRow label="Maximum Upload Size" value="Server-managed" note="Configured by the deployment and upload service." /><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">Log Ingestion</p><Link to="/upload-logs" className="mt-2 inline-flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-200">Open Log Management <ExternalLink size={12} /></Link></div></div>
    </Section>

    <Section number="4" title="AI Configuration" icon={Sparkles}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">AI Provider</p><p className="mt-1 text-sm text-foreground">{provider}</p><div className="mt-2"><Status state={aiState} label={aiState === "online" ? "Configured" : aiState === "checking" ? "Checking status" : "Status unavailable"} /></div></div><SettingRow label="AI Model" value={model} /><SettingRow label="Analysis Settings" value="Configured on the server" note="Model parameters and timeouts are not exposed for editing." /><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">AI Analysis</p><Link to="/ai-analysis" className="mt-2 inline-flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-200">Open AI Analysis <ExternalLink size={12} /></Link></div></div>
    </Section>

    <Section number="5" title="System Monitoring" icon={Activity}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">API Service</p><div className="mt-2"><Status state={apiState} label={apiState === "online" ? "Healthy" : apiState === "checking" ? "Checking" : "Unavailable"} /></div></div><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">AI Service</p><div className="mt-2"><Status state={aiState} label={aiState === "online" ? `Configured · ${model}` : aiState === "checking" ? "Checking" : "Unavailable"} /></div></div><SettingRow label="CPU / Memory / Disk" value="Metrics not exposed" note="Host resource monitoring is not available from this application API." /><div className="rounded-lg border border-border bg-card p-3"><p className="text-[11px] text-muted-foreground">Last Health Check</p><p className="mt-1 flex items-center gap-1.5 text-sm text-foreground"><Clock3 size={13} className="text-muted-foreground" />{lastCheck ? lastCheck.toLocaleTimeString() : "Waiting for check"}</p></div></div>
    </Section>

    <div className="grid gap-4 xl:grid-cols-2">
      <Section number="6" title="Backup & Recovery" icon={RefreshCw}><div className="flex min-h-20 items-center gap-3 rounded-lg border border-border bg-card p-3"><XCircle size={17} className="shrink-0 text-muted-foreground" /><div><p className="text-sm text-foreground">Backup controls are not configured</p><p className="mt-1 text-xs text-muted-foreground">The current backend does not expose backup schedules or restore operations.</p></div></div></Section>
      <Section number="7" title="Configuration History" icon={Clock3}><div className="flex min-h-20 items-center gap-3 rounded-lg border border-border bg-card p-3"><Activity size={17} className="shrink-0 text-muted-foreground" /><div><p className="text-sm text-foreground">Configuration change history is unavailable</p><p className="mt-1 text-xs text-muted-foreground">Administrative audit history is not exposed as a settings history feed yet.</p></div></div></Section>
    </div>
  </section>;
}
