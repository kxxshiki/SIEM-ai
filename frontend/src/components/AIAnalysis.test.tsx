import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import AIAnalysis from "./AIAnalysis";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", () => ({ api, getErrorMessage: (_: unknown, fallback: string) => fallback }));
vi.mock("recharts", () => ({
  Area: () => null, AreaChart: () => null, CartesianGrid: () => null,
  ResponsiveContainer: () => null, Tooltip: () => null, XAxis: () => null, YAxis: () => null,
}));

it("sends only an alert ID and an allowlisted focus from the User Portal", async () => {
  api.get.mockResolvedValue({ data: { alerts: [{ id: 9, alert_type: "Example", description: "Private content",
    severity: "high", status: "NEW", created_at: "2026-01-01T00:00:00Z" }] } });
  api.post.mockResolvedValue({ data: { success: true, analysis: "Review the source event.", model: "example-model",
    execution_time_seconds: 1, cached: false } });
  const user = userEvent.setup();
  render(<AIAnalysis userPortal />);
  expect(await screen.findByRole("heading", { name: "AI Assistant" })).toBeVisible();
  await screen.findByRole("option", { name: /A-9/ });
  await user.selectOptions(screen.getByLabelText("Analysis mode"), "manual");
  await user.selectOptions(screen.getByLabelText("Analysis question"), "correlation");
  await user.click(screen.getByRole("button", { name: "Run AI analysis" }));
  expect(await screen.findByText("Review the source event.")).toBeVisible();
  expect(api.post).toHaveBeenCalledOnce();
  expect(api.post).toHaveBeenCalledWith("/ai/assistant", {
    focus: "correlation", alert_id: 9, evidence_mode: "postgres",
  });
});
