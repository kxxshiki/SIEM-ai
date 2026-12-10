import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { clearQueryCache } from "@/lib/queryCache";
import Reports from "./Reports";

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

  render(<Reports />);
  expect(screen.getByRole("heading", { name: "Security Reports" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Report chart range" })).toBeEnabled();
  expect(screen.getByText("Loading system logs…")).toBeVisible();
  expect(api.get).toHaveBeenCalledWith("/logs", expect.objectContaining({ params: { limit: 10 }, signal: expect.any(AbortSignal) }));
  expect(api.get).toHaveBeenCalledWith("/alerts", expect.objectContaining({ params: expect.objectContaining({ limit: 10 }), signal: expect.any(AbortSignal) }));

  await act(async () => resolveSummary({ data: summary }));
  expect(screen.getByText("123 logs")).toBeVisible();
  expect(screen.getByText("Loading incidents…")).toBeVisible();
  expect(screen.getByRole("button", { name: "Export CSV" })).toBeDisabled();
});
