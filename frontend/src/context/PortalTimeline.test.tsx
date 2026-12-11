import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import { PortalTimelineProvider, TimelineFilter } from "./PortalTimeline";

beforeEach(() => sessionStorage.clear());

it("keeps each portal section's timeline independent and session-persistent", async () => {
  const user = userEvent.setup();
  const view = render(<PortalTimelineProvider session="session-1">
    <TimelineFilter page="dashboard" />
    <TimelineFilter page="reports" />
    <TimelineFilter page="logs" />
  </PortalTimelineProvider>);
  let [dashboard, reports, logs] = screen.getAllByRole("combobox", { name: "Timeline" });
  await user.selectOptions(dashboard, "7d");
  expect(dashboard).toHaveValue("7d");
  expect(reports).toHaveValue("session");
  expect(logs).toHaveValue("session");
  await user.selectOptions(reports, "previous_session");
  expect(dashboard).toHaveValue("7d");
  expect(reports).toHaveValue("previous_session");
  expect(logs).toHaveValue("session");
  await user.selectOptions(logs, "custom");
  expect(screen.getByLabelText("Start date (UTC)")).toBeVisible();
  expect(dashboard).toHaveValue("7d");
  expect(reports).toHaveValue("previous_session");

  view.unmount();
  render(<PortalTimelineProvider session="session-1">
    <TimelineFilter page="dashboard" />
    <TimelineFilter page="reports" />
    <TimelineFilter page="logs" />
  </PortalTimelineProvider>);
  [dashboard, reports, logs] = screen.getAllByRole("combobox", { name: "Timeline" });
  expect(dashboard).toHaveValue("7d");
  expect(reports).toHaveValue("previous_session");
  expect(logs).toHaveValue("custom");
});
