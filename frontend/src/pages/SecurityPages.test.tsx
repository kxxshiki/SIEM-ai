import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { clearQueryCache } from "@/lib/queryCache";
import Alerts from "./Alerts";
import Approvals from "./Approvals";
import Dashboard from "./Dashboard";
import ThreatGraph from "./ThreatGraph";
import UploadLogs from "./UploadLogs";

const mocks = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), role: "user", getAlerts: vi.fn(), investigateAlert: vi.fn(),
  listPendingUsers: vi.fn(), listManagedUsers: vi.fn(), approveUser: vi.fn(),
  listAdminAuditLog: vi.fn(), listAnalystRoleCandidates: vi.fn(),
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

it("uses a multipart upload and displays the server's duplicate result", async () => {
  mocks.post.mockResolvedValue({ data: { filename: "audit.log", status: "duplicate", logs_parsed: 0, logs_failed: 0, alerts_created: 0, message: "This exact file is already uploaded." } });
  const { container } = render(<MemoryRouter><UploadLogs /></MemoryRouter>);
  expect(await screen.findByText("No files uploaded yet.")).toBeVisible();
  const file = new File(["Accepted publickey"], "audit.log", { type: "text/plain" });
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [file] } });
  await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  expect(await screen.findByText(/this exact file is already uploaded/i)).toBeVisible();
  expect(mocks.post).toHaveBeenCalledOnce();
  expect(mocks.post.mock.calls[0][0]).toBe("/logs/upload");
  expect((mocks.post.mock.calls[0][1] as FormData).get("file")).toEqual(file);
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
