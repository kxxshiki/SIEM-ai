import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { clearQueryCache } from "@/lib/queryCache";
import { discardUploadQueue } from "@/lib/uploadQueue";
import Alerts from "./Alerts";
import Approvals from "./Approvals";
import Dashboard from "./Dashboard";
import ThreatGraph from "./ThreatGraph";
import UploadLogs from "./UploadLogs";
import AppLayout from "@/components/layout/AppLayout";
import type { Notice } from "@/context/NotificationContext";
import Spam from "./Spam";
import Notifications from "./Notifications";
import AdminFeedback from "./AdminFeedback";
import { PortalTimelineProvider } from "@/context/PortalTimeline";

const mocks = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), patch: vi.fn(), role: "user", getAlerts: vi.fn(), getAlertById: vi.fn(), investigateAlert: vi.fn(),
  listPendingUsers: vi.fn(), listManagedUsers: vi.fn(), approveUser: vi.fn(),
  deleteManagedUser: vi.fn(),
}));

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ user: { role: mocks.role } }) }));
vi.mock("@/lib/api", async (original) => ({
  ...await original<typeof import("@/lib/api")>(),
  api: { defaults: { baseURL: "http://test/api/v1" }, get: mocks.get, post: mocks.post, patch: mocks.patch },
}));
vi.mock("@/api/alertsApi", () => ({ alertsApi: { getAlerts: mocks.getAlerts, getAlertById: mocks.getAlertById, investigateAlert: mocks.investigateAlert } }));
vi.mock("@/lib/authApi", async (original) => ({
  ...await original<typeof import("@/lib/authApi")>(),
  listPendingUsers: mocks.listPendingUsers, listManagedUsers: mocks.listManagedUsers,
  approveUser: mocks.approveUser,
  deleteManagedUser: mocks.deleteManagedUser,
}));

beforeEach(() => {
  vi.resetAllMocks();
  clearQueryCache();
  sessionStorage.clear();
  discardUploadQueue();
  mocks.role = "user";
  mocks.get.mockImplementation(async (path: string) => ({
    data: path === "/auth/admin/audit-log/page"
      ? { events: [], authentication: [], modules: [], has_more: false }
      : [],
  }));
  mocks.listManagedUsers.mockResolvedValue([]);
});

it("shows the dashboard's empty state from a genuine empty summary shape", async () => {
  mocks.get.mockResolvedValue({ data: { has_data: false, total_logs: 0, total_alerts: 0 } });
  render(<Dashboard />);
  expect(await screen.findByRole("status")).toHaveTextContent("No logs uploaded yet");
  expect(mocks.get).toHaveBeenCalledWith("/dashboard/summary", expect.objectContaining({
    params: { timeline: "session", refresh: false },
    signal: expect.any(AbortSignal),
  }));
  expect(screen.getAllByText("No data yet").length).toBeGreaterThan(0);
});

it("separates a failed dashboard request from an empty dashboard and permits retry", async () => {
  mocks.get.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ data: { has_data: false } });
  render(<Dashboard />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the dashboard");
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("status")).toHaveTextContent("No logs uploaded yet");
});

it("renders an empty Admin Dashboard for an administrator", async () => {
  mocks.role = "admin";
  mocks.get.mockImplementation(async (path: string) => ({
    data: path === "/dashboard/command-overview" ? {
      total_logs: 0, total_alerts: 0, pending_alerts: 0, confirmed_threats: 0,
      trend: [], severity: [], threat_types: [], recent: [], users: [], mitre: [],
      generated_at: "2026-01-01T12:00:00Z",
    } : { threat_types: [], countries: [] },
  }));
  render(<MemoryRouter><Dashboard /></MemoryRouter>);
  expect(await screen.findByRole("heading", { name: /global threat command dashboard/i })).toBeVisible();
  expect((await screen.findAllByText("No data for these filters.")).length).toBeGreaterThan(0);
  expect(mocks.get).toHaveBeenCalledWith("/dashboard/command-overview", expect.any(Object));
});

it("refreshes the active admin page with its current filters and reports failures", async () => {
  mocks.role = "admin";
  let fail = false;
  mocks.get.mockImplementation(async (path: string) => {
    if (path !== "/feedback/admin") return { data: [] };
    if (fail) throw new Error("offline");
    return { data: {
      records: [], total: 0, has_feedback: false, counts: {}, categories: [], rating_trend: [], history: [],
    } };
  });
  render(<MemoryRouter initialEntries={["/admin/feedback"]}><Routes>
    <Route element={<AppLayout />}><Route path="/admin/feedback" element={<AdminFeedback />} /></Route>
  </Routes></MemoryRouter>);

  expect(await screen.findByText("No feedback received yet")).toBeVisible();
  const range = screen.getByRole("combobox", { name: "Feedback time range" });
  await userEvent.selectOptions(range, "7d");
  expect(await screen.findByText("No feedback received yet")).toBeVisible();
  const refresh = screen.getByRole("button", { name: "Refresh page data" });
  mocks.get.mockClear();
  fail = true;
  await userEvent.click(refresh);
  expect(await screen.findByText("Some page data could not be refreshed. Try again.")).toBeVisible();
  expect(mocks.get).toHaveBeenCalledWith("/feedback/admin", expect.objectContaining({
    params: expect.objectContaining({ time_range: "7d" }),
    signal: expect.any(AbortSignal),
  }));
  expect(range).toHaveValue("7d");
  fail = false;
  await userEvent.click(refresh);
  await waitFor(() => expect(screen.queryByText("Some page data could not be refreshed. Try again.")).toBeNull());
});

it("reports an unavailable graph and reconnects automatically", async () => {
  let ready = false;
  mocks.get.mockImplementation(async (path: string) => ({
    data: path === "/graph/visualization"
      ? { nodes: [{ id: "12", labels: ["Event"], properties: { event_type: "login_success" } }], edges: [] }
      : { available: ready, checked: true, message: "Neo4j unavailable" },
  }));
  render(<ThreatGraph />);
  expect(await screen.findByRole("status")).toHaveTextContent("Neo4j unavailable");
  expect(mocks.get).toHaveBeenCalledTimes(1);
  ready = true;
  expect(await screen.findByRole("img", { name: /force-directed network graph/i }, { timeout: 6000 })).toBeVisible();
  expect(screen.getByRole("button", { name: /Event:/ })).toBeVisible();
}, 9000);

it("renders both graph modes, evidence-backed attack paths, and relationship details", async () => {
  const graph = {
    nodes: [
      { id: "ip", labels: ["IP"], properties: { address: "192.0.2.10" } },
      { id: "event", labels: ["Event"], properties: { event_type: "login_attempt" } },
      { id: "alert", labels: ["Alert"], properties: { alert_type: "brute force", severity: "high" } },
    ],
    edges: [
      { id: "r1", source: "ip", target: "event", type: "GENERATED", properties: {} },
      { id: "r2", source: "event", target: "alert", type: "TRIGGERED", properties: {} },
    ],
  };
  mocks.get.mockImplementation(async (path: string) => ({ data: path === "/graph/visualization" ? graph : { available: true, checked: true, pending_syncs: 0 } }));
  render(<ThreatGraph />);
  expect((await screen.findAllByRole("img", { name: /graph/i })).length).toBe(2);
  expect(await screen.findByText(/IP: 192\.0\.2\.10 → Event: login_attempt → Alert: brute force/i)).toBeVisible();
  const visualizationCalls = () => mocks.get.mock.calls.filter(([path]) => path === "/graph/visualization").length;
  const initialCalls = visualizationCalls();
  expect(screen.getByRole("button", { name: "Force-Directed Network" })).toHaveAttribute("aria-pressed", "true");
  await userEvent.click(screen.getByRole("button", { name: "Semantic Attack Graph" }));
  expect(screen.getAllByRole("img", { name: "Semantic attack graph" })).toHaveLength(2);
  expect(screen.getByRole("button", { name: "Semantic Attack Graph" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("button", { name: /Workflow View|Network View|Entity Group View/ })).toBeNull();
  expect(visualizationCalls()).toBe(initialCalls);
  await userEvent.click(screen.getAllByText("TRIGGERED")[0]);
  const relationDetails = screen.getByText("Selected relationship");
  expect(relationDetails).toBeVisible();
  expect(relationDetails.parentElement).toHaveTextContent("TRIGGERED");
});

it("shows the same two graph modes in the Admin portal", async () => {
  mocks.role = "admin";
  mocks.get.mockImplementation(async (path: string) => ({ data: path === "/graph/visualization"
    ? { nodes: [{ id: "host", labels: ["Host"], properties: { hostname: "sensor-1" } }], edges: [] }
    : { available: true, checked: true, pending_syncs: 0 } }));
  render(<ThreatGraph />);
  expect(await screen.findByRole("img", { name: "Force-directed network graph" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Force-Directed Network" })).toHaveAttribute("aria-pressed", "true");
  await userEvent.click(screen.getByRole("button", { name: "Semantic Attack Graph" }));
  expect(screen.getByRole("img", { name: "Semantic attack graph" })).toBeVisible();
});

it("filters User Portal upload history by its own selected timeline", async () => {
  render(<MemoryRouter><PortalTimelineProvider session="upload-timeline-test"><UploadLogs /></PortalTimelineProvider></MemoryRouter>);
  const timeline = await screen.findByRole("combobox", { name: "Timeline" });
  await waitFor(() => expect(mocks.get).toHaveBeenCalledWith("/logs/uploads", expect.objectContaining({
    params: { timeline: "session" },
  })));
  await userEvent.selectOptions(timeline, "previous_session");
  await waitFor(() => expect(mocks.get).toHaveBeenCalledWith("/logs/uploads", expect.objectContaining({
    params: { timeline: "previous_session" },
  })));
});

it("keeps Neo4j connected when loading visualization fails", async () => {
  mocks.get.mockImplementation(async (path: string) => {
    if (path === "/graph/visualization") throw new Error("Query failed");
    return { data: { available: true, checked: true } };
  });
  render(<ThreatGraph />);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.getByText("Connected")).toBeVisible();
});

it("sends 20 user files in one multipart request and shows the batch results", async () => {
  const files = Array.from({ length: 20 }, (_, index) => new File(["Accepted publickey"], `audit-${index}.log`));
  mocks.post.mockResolvedValue({ data: { file_results: files.map((file, index) => ({
    upload_id: index, filename: file.name, status: index === 0 ? "duplicate" : "queued",
    logs_parsed: 0, logs_failed: 0, alerts_created: 0,
    message: index === 0 ? "This exact file is already uploaded." : "Processing continues in the background.",
  })) } });
  const { container } = render(<MemoryRouter><UploadLogs /></MemoryRouter>);
  expect(await screen.findByText("No files uploaded yet.")).toBeVisible();
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files } });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  expect(await screen.findByText(/this exact file is already uploaded/i)).toBeVisible();
  expect(mocks.post).toHaveBeenCalledOnce();
  expect(await screen.findByText(/upload received/i)).toBeVisible();
  expect(mocks.post.mock.calls[0][0]).toBe("/logs/upload/batch");
  expect((mocks.post.mock.calls[0][1] as FormData).getAll("files")).toEqual(files);
});

it("shows an already processed file as a duplicate instead of inheriting its old completed status", async () => {
  const previous = {
    id: 24, filename: "access.log", size_bytes: 17, status: "completed",
    logs_parsed: 12, logs_failed: 1, alerts_created: 2,
    created_at: "2026-12-07T09:00:00Z", error_message: null,
  };
  mocks.get.mockImplementation(async (path: string) => ({ data: path === "/logs/uploads" ? [previous] : [] }));
  mocks.post.mockResolvedValue({ data: { file_results: [{
    upload_id: 24, filename: "access.log", status: "duplicate", logs_parsed: 0,
    logs_failed: 0, alerts_created: 0, message: "This exact file is already uploaded or being processed.",
  }] } });
  const { container } = render(<MemoryRouter><UploadLogs /></MemoryRouter>);
  await screen.findByText("12 logs · 1 failed lines");
  fireEvent.change(container.querySelector("input[type=file]")!, {
    target: { files: [new File(["Accepted publickey"], "access.log")] },
  });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  const progress = await screen.findByRole("region", { name: "Upload progress" });
  expect(within(progress).getByText("Already uploaded")).toBeVisible();
  expect(within(progress).getByText("Duplicate file · no new logs or alerts created")).toBeVisible();
  expect(within(progress).queryByText("completed")).not.toBeInTheDocument();
});

it("offers safe duplicate choices, shows prior upload metadata, and skips by default", async () => {
  const previous = { id: 24, filename: "access.log", size_bytes: 17, status: "completed", logs_parsed: 12,
    logs_failed: 1, alerts_created: 2, created_at: "2026-12-07T09:00:00Z", error_message: null };
  mocks.get.mockImplementation(async (path: string) => ({ data: path === "/logs/uploads" ? [previous] : [] }));
  mocks.post.mockResolvedValue({ data: { file_results: [{ upload_id: 24, filename: "access.log", status: "duplicate", logs_parsed: 0,
    logs_failed: 0, alerts_created: 0, size_bytes: 3, duplicate_upload: { ...previous }, message: "Duplicate file." }] } });
  const { container } = render(<MemoryRouter><UploadLogs /></MemoryRouter>);
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [new File(["abc"], "access.log")] } });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Duplicate Files Detected" });
  expect(within(dialog).getByText("access.log")).toBeVisible();
  expect(within(dialog).getByText("3 B")).toBeVisible();
  expect(within(dialog).getByText(/12\/7\/2026|7\/12\/2026|2026/)).toBeVisible();
  expect(within(dialog).getByText("Duplicate · completed")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: /Skip Duplicates/ })).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Overwrite" })).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Reprocess Existing Upload" })).toBeVisible();
  await userEvent.click(within(dialog).getAllByRole("button", { name: "Cancel" }).at(-1)!);
  expect(await screen.findByRole("button", { name: "Review duplicate files (1)" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Review duplicate files (1)" }));
  await userEvent.click(screen.getByRole("button", { name: /Skip Duplicates/ }));
  expect(screen.queryByRole("alertdialog", { name: "Duplicate Files Detected" })).toBeNull();
  expect(mocks.post).toHaveBeenCalledTimes(1);
});

it("requires confirmation before Overwrite and posts the staged duplicate file", async () => {
  const previous = { id: 41, filename: "audit.log", size_bytes: 3, status: "completed", logs_parsed: 1,
    logs_failed: 0, alerts_created: 0, created_at: "2026-12-07T09:00:00Z", error_message: null };
  mocks.get.mockImplementation(async (path: string) => ({ data: path === "/logs/uploads" ? [previous] : [] }));
  mocks.post.mockImplementation(async (path: string) => path === "/logs/upload/batch"
    ? { data: { file_results: [{ upload_id: 41, filename: "audit.log", status: "duplicate", logs_parsed: 0, logs_failed: 0,
        alerts_created: 0, duplicate_upload: previous, message: "Duplicate file." }] } }
    : { data: { upload_id: 41, filename: "audit.log", status: "queued", logs_parsed: 0, logs_failed: 0, alerts_created: 0, message: "Replacement queued." } });
  const { container } = render(<MemoryRouter><UploadLogs /></MemoryRouter>);
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [new File(["abc"], "audit.log")] } });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Duplicate Files Detected" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Overwrite" }));
  expect(await within(dialog).findByText(/This cannot be undone/)).toBeVisible();
  expect(mocks.post).toHaveBeenCalledTimes(1);
  await userEvent.click(within(dialog).getByRole("button", { name: "Confirm Overwrite" }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
  expect(mocks.post.mock.calls[1][0]).toBe("/logs/uploads/41/overwrite");
  expect((mocks.post.mock.calls[1][1] as FormData).get("file")).toBeInstanceOf(File);
});

it("runs repeat-safe reprocessing from the duplicate dialog in Admin Log Management", async () => {
  mocks.role = "admin";
  const previous = { id: 52, filename: "audit.log", size_bytes: 3, status: "completed", logs_parsed: 1,
    logs_failed: 0, alerts_created: 0, created_at: "2026-12-07T09:00:00Z", error_message: null };
  mocks.get.mockImplementation(async (path: string) => ({ data: path === "/logs/uploads" ? [previous] : [] }));
  mocks.post.mockImplementation(async (path: string) => path === "/logs/upload/batch"
    ? { data: { file_results: [{ upload_id: 52, filename: "audit.log", status: "duplicate", logs_parsed: 0, logs_failed: 0,
        alerts_created: 0, duplicate_upload: previous, message: "Duplicate file." }] } }
    : { data: { upload_id: 52, filename: "audit.log", status: "processing", logs_parsed: 1, logs_failed: 0, alerts_created: 0, message: "Reprocessing." } });
  const { container } = render(<UploadLogs />);
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [new File(["abc"], "audit.log")] } });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Duplicate Files Detected" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Reprocess Existing Upload" }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
  expect(mocks.post.mock.calls[1][0]).toBe("/logs/uploads/52/reprocess");
});

it("keeps the regular user navigation focused on their portal features", async () => {
  render(<MemoryRouter><AppLayout /></MemoryRouter>);
  await userEvent.click(screen.getByRole("button", { name: "Toggle menu" }));
  expect(screen.getByRole("link", { name: "Upload Logs" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Upload Logs" }).compareDocumentPosition(
    screen.getByRole("link", { name: "Security Alerts" }),
  ) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole("link", { name: "AI Assistant" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "User Management" })).not.toBeInTheDocument();
});

it("keeps the existing admin spam popup separate from User Portal notifications", async () => {
  const role = "admin";
  mocks.role = role;
  const storageKey = `siem-reviewed-spam:${role}:undefined`;
  localStorage.removeItem(storageKey);
  const nativeShow = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  const alert = { id: 83, alert_type: "Spam Detected", created_at: "2026-12-07T10:00:00Z", status: "NEW", severity: "medium" };
  let spamReads = 0;
  mocks.get.mockImplementation(async (path: string) => ({
    data: path === "/notifications"
      ? { items: [], unread_count: 1, next_before: null, popups: [] }
      : { alerts: spamReads++ ? [alert] : [] },
  }));
  const portal = () => <MemoryRouter><Routes><Route element={<AppLayout />}>
    <Route index element={<p>Workspace</p>} />
    <Route path="/spam/*" element={<Spam />} />
  </Route></Routes></MemoryRouter>;
  try {
    const page = render(portal());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    const notice = await screen.findByRole("alertdialog", { name: "Spam detected" }, { timeout: 5500 });
    expect(screen.getByRole("link", { name: "New feedback notifications" })).toBeVisible();
    expect(fireEvent(notice, new Event("cancel", { cancelable: true }))).toBe(false);
    await userEvent.click(within(notice).getByRole("button", { name: "Review spam alerts" }));
    expect(await screen.findByRole("heading", { name: "Spam Alerts" })).toBeVisible();
    expect(within(screen.getByRole("list", { name: "Open spam alerts" })).getByText("#83")).toBeVisible();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toBe("[83]");
    page.unmount();
    render(portal());
    await waitFor(() => expect(spamReads).toBe(3));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  } finally {
    HTMLDialogElement.prototype.showModal = nativeShow;
    localStorage.removeItem(storageKey);
  }
}, 10000);

it("shows a queued admin upload and refreshes its processing status", async () => {
  mocks.role = "admin";
  const uploaded = { id: 24, filename: "access.log", status: "completed", created_at: "2026-12-07T09:00:00Z" };
  let accepted = false;
  mocks.get.mockImplementation((url: string) => Promise.resolve({ data:
    url === "/logs/uploads" ? (accepted ? [uploaded] : []) :
    url === "/logs" ? { total: 0, logs: [] } : {},
  }));
  mocks.post.mockImplementation(() => {
    accepted = true;
    return Promise.resolve({ data: { file_results: [{ upload_id: 24, filename: "access.log", size_bytes: 17, status: "queued" }] } });
  });
  const { container } = render(<UploadLogs />);
  await screen.findByText("No uploads in this time range.");
  const file = new File(["Accepted publickey"], "access.log");
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [file] } });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  expect(mocks.post).toHaveBeenCalledWith("/logs/upload/batch", expect.any(FormData), expect.any(Object));
  const progress = await screen.findByRole("region", { name: "Upload progress" });
  expect(await within(progress).findByText("completed", {}, { timeout: 3000 })).toBeVisible();
});

it("streams notifications, highlights the linked row, and persists explicit read actions", async () => {
  const critical: Notice = {
    id: 35, kind: "alert", category: "Security", title: "Critical alerts detected", severity: "critical",
    description: "Analysis detected a critical alert.", timestamp: "2026-12-07T10:00:00Z",
    to: "/alerts?alert=35", action: "View alert", read: false,
  };
  const ordinary: Notice = { ...critical, id: 34, title: "Log analysis completed", kind: "upload", category: "System", severity: null };
  let items = [ordinary];
  const dismissed = new Set<number>();
  const snapshot = () => ({
    items, unread_count: items.filter((item) => !item.read).length, next_before: null,
    popups: items.filter((item) => !item.read && !dismissed.has(item.id)),
  });
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
  }))));
  localStorage.setItem("siem-token", "test-notification-token");
  mocks.get.mockImplementation(async (url: string) => ({ data: url === "/notifications" ? snapshot() : { alerts: [] } }));
  mocks.post.mockImplementation(async (url: string) => {
    if (url.endsWith("/dismiss")) dismissed.add(Number(url.split("/")[2]));
    if (url.endsWith("/read")) items = items.map((item) => item.id === Number(url.split("/")[2]) ? { ...item, read: true } : item);
    if (url.endsWith("/read-all")) items = items.map((item) => ({ ...item, read: true }));
    return {};
  });
  const renderPortal = (path = "/") => render(<MemoryRouter initialEntries={[path]}>
    <Routes><Route element={<AppLayout />}>
      <Route index element={<p>Workspace</p>} />
      <Route path="/notifications" element={<Notifications />} />
      <Route path="/alerts" element={<p>Alert destination</p>} />
    </Route></Routes>
  </MemoryRouter>);

  try {
    const page = renderPortal();
    const popup = await screen.findByRole("complementary", { name: "New notification" });
    await userEvent.click(within(popup).getByRole("button", { name: "Dismiss popup" }));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "New notification" })).not.toBeInTheDocument());
    expect(mocks.post).toHaveBeenCalledWith("/notifications/34/dismiss");
    expect(items[0].read).toBe(false);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    items = [critical, ordinary];
    stream?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(snapshot())}\n\n`));
    const newPopup = await screen.findByRole("complementary", { name: "New notification" });
    expect(within(newPopup).getByText(critical.title)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Toggle menu/ }));
    const navLink = within(screen.getByRole("navigation")).getByRole("link", { name: /Notifications/ });
    expect(navLink).toHaveClass("font-semibold");
    expect(within(navLink).getByLabelText("2 unread notifications")).toBeVisible();
    await userEvent.click(within(newPopup).getByRole("link"));
    expect(await screen.findByText("Alert destination")).toBeVisible();
    page.unmount();
    const notifications = renderPortal("/notifications?notice=35");
    const heading = await screen.findByRole("heading", { name: critical.title });
    expect(heading.closest("li")).toHaveClass("ring-1");
    expect(screen.getByText("2 unread")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Mark Critical alerts detected as read" }));
    expect(await screen.findByText("1 unread")).toBeVisible();

    notifications.unmount();
    renderPortal("/notifications");
    expect(await screen.findByText("1 unread")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Unread" }));
    expect(screen.queryByRole("heading", { name: critical.title })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Mark all as read" }));
    expect(await screen.findByText("No notifications match these filters.")).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem("siem-token");
  }
});

it("suppresses a displayed pop-up after a refresh while keeping its unread notification", async () => {
  const notice: Notice = {
    id: 102, kind: "alert", category: "Security", title: "Critical security event", severity: "critical",
    description: "A new security event arrived.", timestamp: "2026-12-09T10:00:00Z",
    to: "/alerts?alert=102", action: "View alert", read: false,
  };
  mocks.get.mockImplementation(async (path) => ({ data: path === "/notifications"
    ? { items: [notice], unread_count: 1, next_before: null, popups: [notice] }
    : [] }));
  const mount = () => render(<MemoryRouter initialEntries={["/notifications"]}><Routes>
    <Route element={<AppLayout />}><Route path="/notifications" element={<Notifications />} /></Route>
  </Routes></MemoryRouter>);

  const first = mount();
  expect(await screen.findByRole("complementary", { name: "New notification" })).toBeVisible();
  first.unmount();
  mount();
  expect(await screen.findByText("1 unread")).toBeVisible();
  expect(screen.getByRole("heading", { name: notice.title })).toBeVisible();
  expect(screen.queryByRole("complementary", { name: "New notification" })).not.toBeInTheDocument();
});

it("filters server alerts and investigates the selected alert ID", async () => {
  const alert = { id: 9, alert_type: "SSH failure", severity: "high", status: "NEW", rule_name: "signature_match", created_at: "2026-01-01T12:00:00Z", risk_score: 70, confidence: 0.8 };
  mocks.get.mockImplementation(async (path, config) => {
    if (path !== "/alerts") return { data: [] };
    return { data: config.params.search
      ? { alerts: [alert], total: 1 }
      : { alerts: [alert, { ...alert, id: 10, alert_type: "Port scan" }], total: 2 } };
  });
  mocks.investigateAlert.mockResolvedValue({ analysis: "Review the scoped source event." });
  render(<MemoryRouter><Alerts /></MemoryRouter>);
  const search = await screen.findByPlaceholderText(/search alert/i);
  await screen.findByRole("button", { name: "View alert 10" });
  await userEvent.type(search, "SSH");
  await waitFor(() => expect(mocks.get).toHaveBeenCalledWith("/alerts", expect.objectContaining({
    params: expect.objectContaining({ timeline: "session", search: "SSH" }),
    signal: expect.any(AbortSignal),
  })));
  expect(screen.queryByRole("button", { name: "View alert 10" })).not.toBeInTheDocument();
  const row = (await screen.findByRole("button", { name: "View alert 9" })).closest("tr")!;
  await userEvent.click(within(row).getByRole("button", { name: "Investigate" }));
  await waitFor(() => expect(mocks.investigateAlert).toHaveBeenCalledWith("9"));
  expect(await screen.findByRole("button", { name: "Close alert details" })).toBeVisible();
  expect(screen.getByText("Review the scoped source event.")).toBeVisible();
});

it("refreshes the admin approval queue after approving the selected verified account", async () => {
  mocks.listPendingUsers.mockResolvedValueOnce([{ id: 19, username: "review-user", email: "review@example.com", email_verified: true }]).mockResolvedValue([]);
  mocks.approveUser.mockResolvedValue(undefined);
  render(<Approvals />);
  await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
  expect(mocks.approveUser).toHaveBeenCalledWith(19);
  expect(await screen.findByText("No users are waiting for approval.")).toBeVisible();
});

it("filters real audit record shapes and renders authentication activity in the timeline", async () => {
  const events = [
    { id: 3, user: "admin", label: "Suspended user", module: "User Management", status: "Success" },
    { id: 2, user: "operator", label: "Sign-in failed", module: "Authentication", status: "Failed" },
    { id: 1, user: "operator", label: "Signed in", module: "Authentication", status: "Success" },
  ];
  mocks.get.mockImplementation(async (path, { params } = {}) => {
    if (path !== "/auth/admin/audit-log/page") return { data: [] };
    const rows = params.date_from ? [] : events.filter((event) =>
      (!params.search || event.user.includes(params.search)) && (!params.module || event.module === params.module)
        && (!params.status || event.status === params.status));
    return { data: {
      events: rows,
      authentication: rows.filter((event) => event.module === "Authentication"),
      modules: ["Authentication", "User Management"],
      has_more: false,
    } };
  });
  render(<Approvals />);
  const table = within(await screen.findByRole("table", { name: "Audit Log" }));
  const timeline = within(screen.getByRole("complementary", { name: "Authentication Audit Trail" }));
  expect(await table.findByText("Suspended user")).toBeVisible();
  expect(timeline.getByText("Sign-in failed")).toBeVisible();
  expect(timeline.queryByText("Suspended user")).not.toBeInTheDocument();

  await userEvent.type(screen.getByRole("textbox", { name: "Search logs" }), "operator");
  await userEvent.selectOptions(screen.getByLabelText("Filter by Module"), "Authentication");
  await userEvent.selectOptions(screen.getByLabelText("Filter by Status"), "Success");
  expect(await table.findByText("Signed in")).toBeVisible();
  expect(timeline.queryByText("Sign-in failed")).not.toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2026-12-07" } });
  expect(await table.findByText("No audit logs match these filters.")).toBeVisible();
});

it("requires confirmation before deleting a user and protects administrator accounts", async () => {
  const user = { id: 7, username: "member", email: "member@example.com", role: "user", status: "active" };
  const admin = { id: 8, username: "owner", email: "owner@example.com", role: "admin", status: "active" };
  mocks.listManagedUsers.mockResolvedValueOnce([user, admin]).mockResolvedValue([admin]);
  mocks.listPendingUsers.mockResolvedValue([]);
  mocks.deleteManagedUser.mockResolvedValue(undefined);
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  try {
    render(<Approvals />);
    const remove = await screen.findByRole("button", { name: "Delete member" });
    expect(screen.queryByRole("button", { name: "Delete owner" })).not.toBeInTheDocument();
    await userEvent.click(remove);
    expect(mocks.deleteManagedUser).not.toHaveBeenCalled();
    await userEvent.click(remove);
    expect(mocks.deleteManagedUser).toHaveBeenCalledWith(7);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Delete member" })).not.toBeInTheDocument());
  } finally {
    confirm.mockRestore();
  }
});

it("reactivates a suspended account and reloads its directory row", async () => {
  const user = { id: 7, username: "member", email: "member@example.com", role: "user", status: "disabled" };
  mocks.listManagedUsers.mockResolvedValueOnce([user]).mockResolvedValue([{ ...user, status: "active" }]);
  mocks.listPendingUsers.mockResolvedValue([]);
  mocks.post.mockResolvedValue({ data: { message: "member reactivated" } });
  render(<Approvals />);
  await userEvent.click(await screen.findByRole("button", { name: "Reactivate" }));
  expect(mocks.post).toHaveBeenCalledWith("/auth/admin/users/7/status", null, { params: { status: "active" } });
  expect(await screen.findByRole("button", { name: "Suspend" })).toBeVisible();
});

it("shows submitted feedback and saves an administrative review", async () => {
  const record = { id: 12, username: "reporter", email: "reporter@example.com", rating: 4,
    category: "Bug Report", reason: "Upload progress jumped.", created_at: "2026-12-07T09:00:00Z" };
  const before = { records: [{ ...record, status: "pending", priority: "medium" }], total: 1, counts: { pending: 1 },
    average_rating: 4, average_resolution_days: null, categories: [{ name: "Bug Report", count: 1 }], rating_trend: [], history: [] };
  mocks.get.mockResolvedValueOnce({ data: before }).mockResolvedValue({ data: {
    ...before, records: [{ ...record, status: "resolved", priority: "high" }], counts: { resolved: 1 },
    history: [{ id: 2, feedback_id: 12, actor: "admin", status: "resolved", priority: "high",
      note: "Fixed progress display.", created_at: "2026-12-07T10:00:00Z" }],
  } });
  mocks.patch.mockResolvedValue({});
  render(<AdminFeedback />);
  await userEvent.click(await screen.findByRole("button", { name: "Review feedback 12" }));
  await userEvent.selectOptions(screen.getByLabelText("Review status"), "resolved");
  await userEvent.selectOptions(screen.getByLabelText("Priority"), "high");
  await userEvent.type(screen.getByLabelText("Internal response or resolution note"), "Fixed progress display.");
  await userEvent.click(screen.getByRole("button", { name: "Save review" }));
  expect(mocks.patch).toHaveBeenCalledWith("/feedback/admin/12", {
    status: "resolved", priority: "high", note: "Fixed progress display.",
  });
  expect(await screen.findByText("Fixed progress display.")).toBeVisible();
});
