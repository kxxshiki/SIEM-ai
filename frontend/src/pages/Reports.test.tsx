import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { clearQueryCache } from "@/lib/queryCache";
import Reports from "./Reports";
import { PortalTimelineProvider } from "@/context/PortalTimeline";

vi.mock("@/lib/api", () => ({
  api: { get: vi.fn() },
  getErrorMessage: () => "Request failed",
}));

it("shows report controls immediately and renders the summary while activity requests are pending", async () => {
  clearQueryCache();
  const summary = {
    generated_at: "2026-12-07T00:00:00Z",
    total_logs: 123,
    total_alerts: 4,
    active_alerts: 3,
    threats_today: 2,
    critical_open_alerts: 1,
    confirmed_threats: 0,
    threat_trend: [],
    log_volume: [],
    severity_breakdown: [],
    status_breakdown: [],
    attack_types: [],
  };
  let resolveSummary: (response: { data: typeof summary }) => void = () => undefined;
  const summaryResponse = new Promise<{ data: typeof summary }>((resolve) => {
    resolveSummary = resolve;
  });
  vi.mocked(api.get).mockImplementation((url) =>
    url === "/dashboard/summary" ? summaryResponse : new Promise(() => undefined),
  );

  render(<PortalTimelineProvider session="report-test-session"><Reports /></PortalTimelineProvider>);
  expect(screen.getByRole("heading", { name: "Security Reports" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Timeline" })).toBeEnabled();
  expect(screen.getByText("Loading system logs…")).toBeVisible();
  expect(api.get).toHaveBeenCalledWith("/logs", expect.objectContaining({ params: { timeline: "session", limit: 10 }, signal: expect.any(AbortSignal) }));
  expect(api.get).toHaveBeenCalledWith("/alerts", expect.objectContaining({ params: expect.objectContaining({ timeline: "session", limit: 10 }), signal: expect.any(AbortSignal) }));

  await act(async () => resolveSummary({ data: summary }));
  expect(screen.getByText("123 logs")).toBeVisible();
  expect(screen.getByText("Loading incidents…")).toBeVisible();
  expect(screen.getByRole("button", { name: "Export CSV" })).toBeDisabled();
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Timeline" }), "previous_session");
  await act(async () => { await Promise.resolve(); });
  expect(api.get).toHaveBeenCalledWith("/dashboard/summary", expect.objectContaining({
    params: expect.objectContaining({ timeline: "previous_session" }),
  }));
  expect(api.get).toHaveBeenCalledWith("/logs", expect.objectContaining({
    params: expect.objectContaining({ timeline: "previous_session" }),
  }));
});
