import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { clearQueryCache } from "@/lib/queryCache";
import Alerts from "./Alerts";
import Approvals from "./Approvals";
import Dashboard from "./Dashboard";
import ThreatGraph from "./ThreatGraph";
import UploadLogs from "./UploadLogs";
import AppLayout from "@/components/layout/AppLayout";
import Spam from "./Spam";

const mocks = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), role: "user", getAlerts: vi.fn(), investigateAlert: vi.fn(),
  listPendingUsers: vi.fn(), listManagedUsers: vi.fn(), approveUser: vi.fn(),
  listAdminAuditLog: vi.fn(), listAnalystRoleCandidates: vi.fn(),
  deleteManagedUser: vi.fn(),
}));

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ user: { role: mocks.role } }) }));
vi.mock("@/lib/api", async (original) => ({
  ...await original<typeof import("@/lib/api")>(),
  api: { defaults: { baseURL: "http://test/api/v1" }, get: mocks.get, post: mocks.post },
}));
vi.mock("@/api/alertsApi", () => ({ alertsApi: { getAlerts: mocks.getAlerts, investigateAlert: mocks.investigateAlert } }));
vi.mock("@/lib/authApi", async (original) => ({
  ...await original<typeof import("@/lib/authApi")>(),
  listPendingUsers: mocks.listPendingUsers, listManagedUsers: mocks.listManagedUsers,
  approveUser: mocks.approveUser, listAdminAuditLog: mocks.listAdminAuditLog,
  listAnalystRoleCandidates: mocks.listAnalystRoleCandidates,
  deleteManagedUser: mocks.deleteManagedUser,
}));

beforeEach(() => {
  vi.resetAllMocks();
  clearQueryCache();
  mocks.role = "user";
  mocks.get.mockResolvedValue({ data: [] });
  mocks.listManagedUsers.mockResolvedValue([]);
  mocks.listAdminAuditLog.mockResolvedValue([]);
  mocks.listAnalystRoleCandidates.mockResolvedValue([]);
});

it("shows the dashboard's empty state from a genuine empty summary shape", async () => {
  mocks.get.mockResolvedValue({ data: { has_data: false, total_logs: 0, total_alerts: 0 } });
  render(<Dashboard />);
  expect(await screen.findByRole("status")).toHaveTextContent("No logs uploaded yet");
  expect(mocks.get).toHaveBeenCalledWith("/dashboard/summary", { params: { days: 7 } });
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
    data: path === "/alerts" ? { alerts: [] } : {
      has_data: false, total_logs: 0, total_alerts: 0, threat_trend: [], status_breakdown: [],
      severity_breakdown: [], generated_at: "2026-01-01T12:00:00Z",
    },
  }));
  render(<MemoryRouter><Dashboard /></MemoryRouter>);
  expect(await screen.findByRole("heading", { name: "Admin Dashboard" })).toBeVisible();
  expect(await screen.findByText("No alert data available.")).toBeVisible();
  await waitFor(() => expect(mocks.get).toHaveBeenCalledWith("/alerts", { params: { limit: 100 } }));
});

it("reports an unavailable graph without requesting visualization and recovers on refresh", async () => {
  mocks.get.mockResolvedValueOnce({ data: { available: false, message: "Neo4j unavailable" } })
    .mockResolvedValueOnce({ data: { available: true } })
    .mockResolvedValueOnce({ data: { nodes: [{ id: "12", labels: ["Event"], properties: { event_type: "login_success" } }], edges: [] } });
  render(<ThreatGraph />);
  expect(await screen.findByRole("status")).toHaveTextContent("Neo4j unavailable");
  expect(mocks.get).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByRole("img", { name: /interactive graph/i })).toBeVisible();
  expect(screen.getByRole("button", { name: /Event:/ })).toBeVisible();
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

it("keeps the regular user navigation focused on their portal features", async () => {
  render(<MemoryRouter><AppLayout /></MemoryRouter>);
  await userEvent.click(screen.getByRole("button", { name: "Toggle menu" }));
  expect(screen.getByRole("link", { name: "Upload Logs" })).toBeVisible();
  expect(screen.queryByRole("link", { name: "AI Assistant" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "User Management" })).not.toBeInTheDocument();
});

it.each(["user", "admin"])("holds an injected spam notification until the %s opens Spam Alerts", async (role) => {
  mocks.role = role;
  const storageKey = `siem-reviewed-spam:${role}:undefined`;
  localStorage.removeItem(storageKey);
  const nativeShow = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  const alert = { id: 83, alert_type: "Spam Detected", created_at: "2026-12-07T10:00:00Z", status: "NEW", severity: "medium" };
  mocks.get.mockResolvedValueOnce({ data: { alerts: [] } }).mockResolvedValue({ data: { alerts: [alert] } });
  const portal = () => <MemoryRouter><Routes><Route element={<AppLayout />}>
    <Route index element={<p>Workspace</p>} />
    <Route path="/spam/*" element={<Spam />} />
  </Route></Routes></MemoryRouter>;
  try {
    const page = render(portal());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    const notice = await screen.findByRole("alertdialog", { name: "Spam detected" }, { timeout: 5500 });
    expect(fireEvent(notice, new Event("cancel", { cancelable: true }))).toBe(false);
    await userEvent.click(within(notice).getByRole("button", { name: "Review spam alerts" }));
    expect(await screen.findByRole("heading", { name: "Spam Alerts" })).toBeVisible();
    expect(within(screen.getByRole("list", { name: "Open spam alerts" })).getByText("#83")).toBeVisible();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toBe("[83]");
    page.unmount();
    render(portal());
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(3));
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
    return Promise.resolve({ data: { upload_id: 24, filename: "access.log", size_bytes: 17, status: "queued" } });
  });
  const { container } = render(<UploadLogs />);
  await screen.findByText("No uploads yet");
  const file = new File(["Accepted publickey"], "access.log");
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [file] } });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  expect(await screen.findByText("1 file(s) queued. Processing continues in the background.")).toBeVisible();
  expect(mocks.post).toHaveBeenCalledWith("/logs/admin/upload", expect.any(FormData));
  expect(await screen.findByText("completed", {}, { timeout: 3000 })).toBeVisible();
});

it("filters server alerts and investigates the selected alert ID", async () => {
  const alert = { id: 9, alert_type: "SSH failure", severity: "high", status: "NEW", rule_name: "signature_match", created_at: "2026-01-01T12:00:00Z", risk_score: 70, confidence: 0.8 };
  const updated = { ...alert, status: "UNDER_INVESTIGATION" };
  mocks.getAlerts.mockResolvedValueOnce([alert, { ...alert, id: 10, alert_type: "Port scan" }]).mockResolvedValue([updated]);
  mocks.investigateAlert.mockResolvedValue({ analysis: "Review the scoped source event." });
  render(<Alerts />);
  const search = await screen.findByPlaceholderText(/search alert/i);
  const first = await screen.findByRole("button", { name: "View alert 9" });
  await userEvent.type(search, "SSH");
  expect(screen.queryByRole("button", { name: "View alert 10" })).not.toBeInTheDocument();
  const row = first.closest("tr")!;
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
  mocks.listAdminAuditLog.mockResolvedValue([
    { id: 3, user: "admin", action: "user_disabled", target: "review-user", timestamp: "2026-12-07T12:00:00Z" },
    { id: 2, user: "operator", action: "login_failed", target: null, timestamp: "2026-12-07T11:00:00Z" },
    { id: 1, user: "operator", action: "login", target: null, timestamp: "2026-12-01T11:00:00Z" },
  ]);
  render(<Approvals />);
  const table = within(await screen.findByRole("table", { name: "Audit Log" }));
  const timeline = within(screen.getByRole("complementary", { name: "Authentication Audit Trail" }));
  expect(await table.findByText("Suspended user")).toBeVisible();
  expect(timeline.getByText("Sign-in failed")).toBeVisible();
  expect(timeline.queryByText("Suspended user")).not.toBeInTheDocument();

  await userEvent.type(screen.getByRole("textbox", { name: "Search logs" }), "operator");
  await userEvent.selectOptions(screen.getByLabelText("Filter by Module"), "Authentication");
  await userEvent.selectOptions(screen.getByLabelText("Filter by Status"), "Success");
  expect(table.getByText("Signed in")).toBeVisible();
  expect(timeline.queryByText("Sign-in failed")).not.toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2026-12-07" } });
  expect(table.getByText("No audit logs match these filters.")).toBeVisible();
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
