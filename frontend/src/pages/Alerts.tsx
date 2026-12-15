
import { useEffect, useState } from "react";
import { usePageRefresh } from "@/lib/pageRefresh";
import { useAuth } from "@/context/AuthContext";
import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";
import { invalidateCachedQueries, useCachedQuery } from "@/lib/queryCache";
import { Select } from "@/components/ui/select";
import type { AlertsResponse } from "@/api/alertsApi";
import { useSearchParams } from "react-router-dom";
import {
  Search,
  MoreHorizontal,
  CheckCircle2,
  AlertTriangle,
  Shield,
  X,
  Clock,
  RefreshCw,
  BrainCircuit,
  Loader2,
  AlertCircle,
  FileText,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import { alertsApi } from "@/api/alertsApi";
import { api } from "@/lib/api";
import type { UploadHistoryItem } from "@/types";
import type { Alert, AlertStatus } from "@/types/alert.types";

const statusStyles: Record<AlertStatus, string> = {
  NEW: "bg-blue-500/15 text-blue-300 border-blue-500/30",
  UNDER_INVESTIGATION:
    "bg-amber-500/15 text-amber-300 border-amber-500/30",
  CONFIRMED_THREAT:
    "bg-red-500/15 text-red-300 border-red-500/30",
  FALSE_POSITIVE:
    "bg-slate-500/15 text-muted-foreground border-slate-500/30",
  RESOLVED:
    "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
};

const statusLabels: Record<AlertStatus, string> = {
  NEW: "New",
  UNDER_INVESTIGATION: "Investigating",
  CONFIRMED_THREAT: "Confirmed Threat",
  FALSE_POSITIVE: "False Positive",
  RESOLVED: "Resolved",
};

function getErrorMessage(error: unknown): string {
  const apiError = error as {
    response?: { data?: { detail?: string } };
    message?: string;
  };

  return (
    apiError.response?.data?.detail ||
    apiError.message ||
    "Something went wrong. Please try again."
  );
}

function formatDate(value?: string | null): string {
  if (!value) return "—";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return value;

  return date.toLocaleString();
}

const PAGE_SIZE = 25;
const NO_ALERTS: Alert[] = [];

export default function Alerts() {
  const { user } = useAuth();
  const { scopeKey, selection, ready } = usePortalTimeline("alerts");
  const portal = user?.role === "user";
  const [severity, setSeverity] = useState("");
  const [status, setStatus] = useState("");
  const [attackType, setAttackType] = useState("");
  const [term, setTerm] = useState("");
  const [pagination, setPagination] = useState({ key: "", page: 0 });
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedAlert = searchParams.get("alert");
  const [advice, setAdvice] = useState<{ id: number; analysis: string } | null>(null);
  const [selectedAlert, setSelectedAlert] = useState<Alert | null>(null);
  const [search, setSearch] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionAlertId, setActionAlertId] = useState<number | null>(null);
  const filters = { ...selection, severity, status, attack_type: attackType, search: term };
  const filterKey = portal ? `${scopeKey}:alerts:${JSON.stringify(filters)}` : "staff:alerts";
  const page = pagination.key === filterKey ? pagination.page : 0;
  const setPage = (value: number) => setPagination({ key: filterKey, page: value });
  const listing = useCachedQuery<AlertsResponse>(
    `${filterKey}:${page}`,
    (refresh, signal) => api.get<AlertsResponse>("/alerts", { params: portal
      ? { ...filters, skip: page * PAGE_SIZE, limit: PAGE_SIZE, refresh } : { refresh }, signal }).then(({ data }) => data),
    { enabled: !portal || ready, staleMs: 1000, pollMs: 10000, registerRefresh: false },
  );
  const uploads = useCachedQuery<UploadHistoryItem[]>(
    portal ? `${scopeKey}:alert-uploads` : "staff:alert-uploads",
    (_refresh, signal) => api.get<UploadHistoryItem[]>("/logs/uploads", { params: {
      ...(portal ? selection : {}), limit: 5,
    }, signal }).then(({ data }) => data),
    { enabled: !portal || ready, staleMs: 1000, pollMs: 10000, registerRefresh: false },
  );
  const recentUploads = uploads.data ?? [];
  const alerts = listing.data?.alerts ?? NO_ALERTS;
  const isLoading = (!portal || ready) && !listing.data && !listing.error;
  const pageError = listing.error ? getErrorMessage(listing.error) : "";
  const resultCount = listing.data?.total ?? 0;
  const lastPage = Math.max(0, Math.ceil(resultCount / PAGE_SIZE) - 1);

  useEffect(() => {
    const timeout = window.setTimeout(() => setTerm(search.trim()), 200);
    return () => window.clearTimeout(timeout);
  }, [search]);

  useEffect(() => {
    if (portal && listing.data && page > lastPage) setPagination({ key: filterKey, page: lastPage });
  }, [filterKey, lastPage, listing.data, page, portal]);

  const loadAlerts = listing.refetch;
  usePageRefresh(async () => {
    const [ok] = await Promise.all([listing.refetch(), uploads.refetch()]);
    return ok;
  }, !portal || ready);


  useEffect(() => {
    if (!requestedAlert || !/^\d+$/.test(requestedAlert)) return;
    let active = true;
    alertsApi.getAlertById(requestedAlert)
      .then((alert) => { if (active) setSelectedAlert(alert); })
      .catch((error) => { if (active) setActionError(getErrorMessage(error)); });
    return () => { active = false; };
  }, [requestedAlert]);

  function closeAlert() {
    setSelectedAlert(null);
    if (requestedAlert) {
      const next = new URLSearchParams(searchParams);
      next.delete("alert");
      setSearchParams(next, { replace: true });
    }
  }

  useEffect(() => {
    setSelectedAlert((current) => current ? alerts.find((alert) => alert.id === current.id) ?? current : null);
  }, [alerts]);

  const filteredAlerts = portal || !term ? alerts : alerts.filter((alert) =>
    [alert.alert_type, alert.source_filename, alert.rule_name, alert.severity, alert.status,
      alert.ip_address, alert.description, alert.investigation_reason, alert.mitre_technique_name]
      .some((value) => value?.toLowerCase().includes(term.toLowerCase())),
  );

  const resolvedCount = alerts.filter(
    (alert) => alert.status === "RESOLVED",
  ).length;

  const investigatingCount = alerts.filter(
    (alert) => alert.status === "UNDER_INVESTIGATION",
  ).length;

  const highRiskCount = alerts.filter((alert) =>
    ["HIGH", "CRITICAL"].includes(alert.severity.toUpperCase()),
  ).length;

  const handleInvestigate = async (alert: Alert) => {
    setActionError("");
    setActionAlertId(alert.id);

    try {
      const result = await alertsApi.investigateAlert(String(alert.id));
      setAdvice({ id: alert.id, analysis: result.analysis });
      setSelectedAlert(alert);
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setActionAlertId(null);
    }
  };

  const handleResolve = async (alert: Alert) => {
    setActionError("");
    setActionAlertId(alert.id);

    try {
      const updated = await alertsApi.resolveAlert(String(alert.id));

      if (portal) invalidateCachedQueries(`${scopeKey.split(":").slice(0, 2).join(":")}:`);
      void listing.refetch();
      setSelectedAlert(updated);
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setActionAlertId(null);
    }
  };

  const canInvestigate = (alert: Alert) =>
    alert.status !== "UNDER_INVESTIGATION" &&
    alert.status !== "RESOLVED";

  return (
    <div className="relative min-h-screen space-y-6 p-2 text-foreground sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Alerts</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Security detections and AI-powered investigations
          </p>
        </div>

        <Button
          variant="outline"
          size="sm"
          disabled={isLoading}
          onClick={() => void loadAlerts()}
          className="gap-2 border-border bg-card text-foreground hover:bg-accent"
        >
          <RefreshCw
            size={14}
            className={isLoading ? "animate-spin" : ""}
          />
          Refresh
        </Button>
      </div>

      {portal && <TimelineFilter page="alerts" />}

      {pageError && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">
          <AlertCircle size={18} className="mt-0.5 shrink-0" />
          <div className="flex-1">
            <p>{pageError}</p>
            <p className="mt-1 text-xs text-red-300/80">
              Check that the backend is running and your session is
              authenticated.
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void loadAlerts()}
            className="border-red-500/30 text-red-200"
          >
            Retry
          </Button>
        </div>
      )}

      {actionError && (
        <div className="flex items-start justify-between gap-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">
          <span>{actionError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setActionError("")}
          >
            <X size={16} />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="flex flex-col justify-between border-border bg-card p-5">
          <span className="text-sm text-muted-foreground">Total Alerts</span>
          <span className="mt-4 text-3xl font-bold">
            {isLoading ? "—" : portal ? resultCount : alerts.length}
          </span>
          <span className="mt-2 text-xs text-muted-foreground">
            Retrieved from the backend
          </span>
        </Card>

        <Card className="flex flex-col justify-between border-border bg-card p-5">
          <span className="text-sm text-muted-foreground">High / Critical</span>
          <span className="mt-4 text-3xl font-bold text-red-300">
            {isLoading ? "—" : listing.data?.counts?.high ?? highRiskCount}
          </span>
          <span className="mt-2 text-xs text-muted-foreground">
            Alerts with elevated severity
          </span>
        </Card>

        <Card className="flex flex-col justify-between border-border bg-card p-5">
          <span className="text-sm text-muted-foreground">Investigating</span>
          <span className="mt-4 text-3xl font-bold text-amber-300">
            {isLoading ? "—" : listing.data?.counts?.investigating ?? investigatingCount}
          </span>
          <span className="mt-2 text-xs text-muted-foreground">
            AI analysis may still be running
          </span>
        </Card>

        <Card className="flex flex-col justify-between border-border bg-card p-5">
          <span className="text-sm text-muted-foreground">Resolved Alerts</span>
          <span className="mt-4 text-3xl font-bold text-emerald-300">
            {isLoading ? "—" : listing.data?.counts?.resolved ?? resolvedCount}
          </span>
          <span className="mt-2 text-xs text-muted-foreground">
            Resolved in the current alert list
          </span>
        </Card>
      </div>

      <Card className="overflow-hidden border-border bg-card">
        <div className="border-b border-border p-4">
          <h2 className="text-sm font-semibold text-foreground">Recently uploaded files</h2>
          <p className="mt-1 text-xs text-muted-foreground">Your upload history stays saved while you review these alerts.</p>
        </div>
        {recentUploads.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">No uploaded files found.</p>
        ) : (
          <ul className="divide-y divide-border">
            {recentUploads.map((upload) => (
              <li key={upload.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <FileText size={16} className="shrink-0 text-purple-300" />
                <span className="min-w-0 flex-1 truncate text-sm text-foreground">{upload.filename || "uploaded-log"}</span>
                <span className="text-xs text-muted-foreground">{upload.logs_parsed.toLocaleString()} logs · {upload.alerts_created.toLocaleString()} alerts · {upload.status}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[240px] max-w-xl flex-1">
          <Search
            size={16}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={search}
            maxLength={200}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search alert, severity, IP, or AI findings..."
            className="border-border bg-card pl-9 text-foreground placeholder:text-muted-foreground focus-visible:ring-purple-500"
          />
        </div>
        {portal && <>
          <Select aria-label="Severity" className="w-auto" value={severity} onChange={(event) => setSeverity(event.target.value)}>
            <option value="">All severities</option>
            {["critical", "high", "medium", "low", "info"].map((level) => <option key={level}>{level}</option>)}
          </Select>
          <Select aria-label="Status" className="w-auto" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
          <Input aria-label="Attack type" placeholder="Attack type" className="w-auto" maxLength={100}
            value={attackType} onChange={(event) => setAttackType(event.target.value)} />
        </>}
        <span className="text-sm text-muted-foreground">
          {portal ? resultCount : filteredAlerts.length} result(s)
        </span>
      </div>

      <Card className="overflow-hidden border-border bg-card">
        <div className="border-b border-border p-4 text-sm font-semibold text-muted-foreground">
          Security Alerts
        </div>

        <Table>
          <TableHeader>
            <TableRow className="border-border hover:bg-transparent">
              <TableHead className="text-muted-foreground">Alert</TableHead>
              <TableHead className="text-muted-foreground">Uploaded file</TableHead>
              <TableHead className="text-muted-foreground">Severity</TableHead>
              <TableHead className="text-muted-foreground">Risk Score</TableHead>
              <TableHead className="text-muted-foreground">Source IP</TableHead>
              <TableHead className="text-muted-foreground">Created</TableHead>
              <TableHead className="text-muted-foreground">Status</TableHead>
              <TableHead className="text-right text-muted-foreground">
                Actions
              </TableHead>
            </TableRow>
          </TableHeader>

          <TableBody>
            {isLoading && alerts.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={8}
                  className="py-16 text-center text-muted-foreground"
                >
                  <Loader2 className="mx-auto mb-2 animate-spin" size={22} />
                  Loading alerts...
                </TableCell>
              </TableRow>
            ) : filteredAlerts.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={8}
                  className="py-16 text-center text-muted-foreground"
                >
                  {search
                    ? "No alerts match your search."
                    : "No alerts found. Upload or ingest logs to generate detections."}
                </TableCell>
              </TableRow>
            ) : (
              filteredAlerts.map((alert) => (
                <TableRow
                  key={alert.id}
                  className="cursor-pointer border-border transition-colors hover:bg-accent"
                  onClick={() => setSelectedAlert(alert)}
                >
                  <TableCell>
                    <div className="flex items-start gap-2.5">
                      <div className="mt-0.5 shrink-0 rounded bg-purple-500/10 p-1.5 text-purple-300">
                        <Shield size={15} />
                      </div>
                      <div className="min-w-0">
                        <div className="line-clamp-2 font-medium text-foreground">
                          {alert.rule_name || alert.alert_type}
                        </div>
                        <div className="mt-1 text-xs text-muted-foreground">
                          ID {alert.id} · {alert.alert_type}
                        </div>
                      </div>
                    </div>
                  </TableCell>

                  <TableCell className="max-w-[200px]">
                    <span className="flex items-center gap-2 truncate text-xs text-muted-foreground" title={alert.source_filename || "Filename unavailable"}>
                      <FileText size={14} className="shrink-0 text-purple-300" />
                      <span className="truncate">{alert.source_filename || "—"}</span>
                    </span>
                  </TableCell>

                  <TableCell>
                    <span className="rounded border border-border bg-card px-2 py-1 text-xs text-foreground">
                      {alert.severity}
                    </span>
                  </TableCell>

                  <TableCell className="font-mono text-muted-foreground">
                    {Number(alert.risk_score).toFixed(1)}
                  </TableCell>

                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {alert.ip_address || "—"}
                  </TableCell>

                  <TableCell className="text-xs text-muted-foreground">
                    {formatDate(alert.created_at)}
                  </TableCell>

                  <TableCell>
                    <span
                      className={cn(
                        "inline-block rounded-full border px-2.5 py-1 text-xs font-medium",
                        statusStyles[alert.status],
                      )}
                    >
                      {statusLabels[alert.status]}
                    </span>
                  </TableCell>

                  <TableCell
                    className="text-right"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <div className="flex items-center justify-end gap-2">
                      {canInvestigate(alert) && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={actionAlertId === alert.id}
                          className="h-8 gap-1.5 border-purple-500/40 bg-purple-600/15 text-xs text-purple-200 hover:bg-purple-600/30 hover:text-white"
                          onClick={() => void handleInvestigate(alert)}
                        >
                          {actionAlertId === alert.id ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <BrainCircuit size={13} />
                          )}
                          Investigate
                        </Button>
                      )}

                      {alert.status !== "RESOLVED" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={actionAlertId === alert.id}
                          className="h-8 border-emerald-500/30 text-xs text-emerald-300 hover:bg-emerald-500/10"
                          onClick={() => void handleResolve(alert)}
                        >
                          <CheckCircle2 size={13} className="mr-1" />
                          Resolve
                        </Button>
                      )}

                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`View alert ${alert.id}`}
                        className="h-8 w-8 text-muted-foreground hover:text-white"
                        onClick={() => setSelectedAlert(alert)}
                      >
                        <MoreHorizontal size={16} />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        {portal && lastPage > 0 && <nav aria-label="Alert pages" className="flex items-center justify-end gap-3 p-4">
          <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
          <span className="text-sm">Page {page + 1} of {lastPage + 1}</span>
          <Button size="sm" variant="outline" disabled={page >= lastPage} onClick={() => setPage(page + 1)}>Next</Button>
        </nav>}
      </Card>

      {selectedAlert && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              closeAlert();
            }
          }}
        >
          <div className="max-h-[90vh] w-full max-w-3xl overflow-hidden rounded-2xl border border-border bg-card shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-6 py-4">
              <div className="flex items-center gap-2">
                <AlertTriangle className="text-purple-400" size={20} />
                <h2 className="text-lg font-bold text-foreground">
                  Alert Details
                </h2>
              </div>
              <Button
                size="icon"
                variant="ghost"
                aria-label="Close alert details"
                className="h-8 w-8 text-muted-foreground hover:text-white"
                onClick={closeAlert}
              >
                <X size={18} />
              </Button>
            </div>

            <div className="max-h-[calc(90vh-140px)] space-y-5 overflow-y-auto p-6">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider text-purple-300">
                  {selectedAlert.alert_type}
                </div>
                <h3 className="mt-1 text-lg font-semibold text-foreground">
                  {selectedAlert.rule_name}
                </h3>
                {selectedAlert.description && (
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                    {selectedAlert.description}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-card p-4 sm:grid-cols-3">
                <div>
                  <span className="mb-1 block text-[11px] text-muted-foreground">
                    Source IP
                  </span>
                  <span className="break-all font-mono text-sm text-purple-300">
                    {selectedAlert.ip_address || "—"}
                  </span>
                </div>
                <div>
                  <span className="mb-1 block text-[11px] text-muted-foreground">
                    Risk Score
                  </span>
                  <span className="font-mono text-sm text-foreground">
                    {selectedAlert.risk_score}
                  </span>
                </div>
                <div>
                  <span className="mb-1 block text-[11px] text-muted-foreground">
                    Confidence
                  </span>
                  <span className="font-mono text-sm text-foreground">
                    {selectedAlert.confidence == null ? "Not calibrated" : `${(selectedAlert.confidence * 100).toFixed(1)}%`}
                  </span>
                </div>
                <div>
                  <span className="mb-1 block text-[11px] text-muted-foreground">
                    Created
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {formatDate(selectedAlert.created_at)}
                  </span>
                </div>
                <div>
                  <span className="mb-1 block text-[11px] text-muted-foreground">
                    Investigated By
                  </span>
                  <span className="text-sm text-muted-foreground">
                    {selectedAlert.investigated_by || "—"}
                  </span>
                </div>
                <div>
                  <span className="mb-1 block text-[11px] text-muted-foreground">
                    Investigation Started
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {formatDate(selectedAlert.investigated_at)}
                  </span>
                </div>
              </div>

              {selectedAlert.mitre_technique_id && (
                <div className="rounded-lg border border-border p-4">
                  <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    MITRE ATT&CK
                  </h4>
                  <p className="text-sm text-foreground">
                    {selectedAlert.mitre_technique_id}
                    {selectedAlert.mitre_technique_name
                      ? ` — ${selectedAlert.mitre_technique_name}`
                      : ""}
                  </p>
                  {selectedAlert.mitre_tactic && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Tactic: {selectedAlert.mitre_tactic}
                    </p>
                  )}
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <BrainCircuit size={17} className="text-purple-300" />
                  <h4 className="text-sm font-semibold text-purple-200">
                    AI Investigation
                  </h4>
                </div>

                {selectedAlert.status === "UNDER_INVESTIGATION" &&
                !selectedAlert.investigation_reason ? (
                  <div className="flex items-center gap-3 rounded-lg border border-amber-500/20 bg-amber-500/5 p-4 text-sm text-amber-200">
                    <Loader2 size={18} className="animate-spin" />
                    <div>
                      <p className="font-medium">Investigation in progress</p>
                      <p className="mt-1 text-xs text-amber-200/70">
                        Waiting for the backend to save the Ollama analysis.
                        This panel refreshes automatically while the
                        investigation is running.
                      </p>
                    </div>
                  </div>
                ) : selectedAlert.investigation_reason ? (
                  <pre className="whitespace-pre-wrap break-words rounded-lg border border-purple-500/20 bg-card p-4 font-sans text-sm leading-relaxed text-foreground">
                    {selectedAlert.investigation_reason}
                  </pre>
                ) : (
                  <p className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
                    No investigation result has been saved yet. Click
                    Investigate to analyze the associated log and available
                    graph context.
                  </p>
                )}
              </div>

                  {actionError && <div role="alert" className="rounded-md border border-amber-500/25 bg-amber-500/5 p-3 text-sm text-amber-200">{actionError}<Button variant="outline" size="sm" className="ml-3" disabled={actionAlertId === selectedAlert.id} onClick={() => void handleInvestigate(selectedAlert)}>Retry AI investigation</Button></div>}
                  {advice?.id === selectedAlert.id && (
                <section aria-live="polite" className="rounded-lg border border-border p-3">
                  <h3 className="text-sm font-semibold">AI review recommendations</h3>
                  <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{advice.analysis}</p>
                </section>
              )}

              {selectedAlert.recommended_action && (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                    Recommended Action
                  </h4>
                  <p className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-4 text-sm leading-relaxed text-emerald-100">
                    {selectedAlert.recommended_action}
                  </p>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-card px-6 py-4">
              {canInvestigate(selectedAlert) && (
                <Button
                  disabled={actionAlertId === selectedAlert.id}
                  className="gap-2 bg-purple-600 text-white hover:bg-purple-700"
                  onClick={() => void handleInvestigate(selectedAlert)}
                >
                  {actionAlertId === selectedAlert.id ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : (
                    <BrainCircuit size={16} />
                  )}
                  Investigate with AI
                </Button>
              )}

              {selectedAlert.status !== "RESOLVED" && (
                <Button
                  disabled={actionAlertId === selectedAlert.id}
                  variant="outline"
                  className="gap-2 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10"
                  onClick={() => void handleResolve(selectedAlert)}
                >
                  <CheckCircle2 size={16} />
                  Mark Resolved
                </Button>
              )}

              <Button
                variant="outline"
                className="border-border text-muted-foreground hover:bg-accent"
                onClick={closeAlert}
              >
                Close
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
