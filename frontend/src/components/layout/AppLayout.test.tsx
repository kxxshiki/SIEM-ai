import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import AppLayout from "./AppLayout";
import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({ user: { username: "admin", role: "admin" }, logout: vi.fn(), showWelcome: false,
    dismissWelcome: vi.fn(), refreshUser: vi.fn() }),
}));
vi.mock("@/context/NotificationContext", () => ({
  NotificationProvider: ({ children }: { children: ReactNode }) => children,
  useNotifications: () => ({ unread: 0, markAll: vi.fn() }),
}));
vi.mock("@/components/SpamAlertNotice", () => ({
  default: () => null,
  useSpamAlerts: () => ({ unread: [], refresh: vi.fn(), acknowledge: vi.fn() }),
}));
vi.mock("@/lib/uploadQueue", () => ({ useUploadQueue: () => [], startUploadQueue: vi.fn() }));
vi.mock("@/lib/prefetch", () => ({ portalPreloads: {}, preloadAIAnalysis: vi.fn(() => Promise.resolve()), preloadReports: vi.fn(() => Promise.resolve()) }));
vi.mock("@/components/layout/ProfileDropdown", () => ({ default: () => null }));

function AdminTimelineProbe() {
  const { selection } = usePortalTimeline("alerts");
  return <><TimelineFilter page="alerts" /><output aria-label="Selected timeline">{selection.timeline}</output></>;
}

it("keeps admin timelines interactive inside the actual portal layout", async () => {
  render(<MemoryRouter initialEntries={["/admin/security-alerts"]}><Routes>
    <Route element={<AppLayout />}><Route path="/admin/security-alerts" element={<AdminTimelineProbe />} /></Route>
  </Routes></MemoryRouter>);
  const timeline = screen.getByRole("combobox", { name: "Timeline" });
  expect(timeline).toHaveValue("session");
  fireEvent.change(timeline, { target: { value: "previous_session" } });
  expect(timeline).toHaveValue("previous_session");
  expect(screen.getByLabelText("Selected timeline")).toHaveTextContent("previous_session");
});
