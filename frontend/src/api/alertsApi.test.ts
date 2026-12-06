import { beforeEach, expect, it, vi } from "vitest";
import { alertsApi } from "./alertsApi";

const client = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock("./axiosClient", () => ({ default: client }));

beforeEach(() => vi.resetAllMocks());

it("unwraps a paginated alert response and requests the selected alert ID", async () => {
  const alert = { id: 7, status: "NEW" };
  client.get.mockResolvedValueOnce({ data: { total: 1, alerts: [alert] } }).mockResolvedValueOnce({ data: alert });
  await expect(alertsApi.getAlerts()).resolves.toEqual([alert]);
  await expect(alertsApi.getAlertById("7")).resolves.toEqual(alert);
  expect(client.get.mock.calls).toEqual([["/alerts"], ["/alerts/7"]]);
});

it("uses the investigation and resolution endpoints and preserves server errors", async () => {
  client.post.mockResolvedValue({ data: { analysis: "Review the evidence." } });
  client.put.mockResolvedValueOnce({ data: { id: 7, status: "RESOLVED" } }).mockRejectedValueOnce(new Error("request failed"));
  await expect(alertsApi.investigateAlert("7")).resolves.toMatchObject({ analysis: "Review the evidence." });
  expect(client.post).toHaveBeenCalledWith("/alerts/7/investigate");
  await expect(alertsApi.resolveAlert("7")).resolves.toMatchObject({ status: "RESOLVED" });
  expect(client.put).toHaveBeenCalledWith("/alerts/7/action", { action: "RESOLVED" });
  await expect(alertsApi.updateAlertStatus("7", "FALSE_POSITIVE")).rejects.toThrow("request failed");
});
