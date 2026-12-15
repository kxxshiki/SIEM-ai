import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { OperationNotificationProvider, useOperationNotifications } from "./OperationNotificationContext";

function Controls() {
  const operations = useOperationNotifications();
  return <>
    <button onClick={() => operations.notify({ id: "delete:abc", title: "Delete uploads", message: "Cleanup is running.", status: "processing",
      monitorPath: "/logs/upload-deletions/abc", steps: [
        { label: "PostgreSQL cleanup", status: "complete" },
        { label: "Neo4j graph cleanup", status: "retrying" },
        { label: "Dashboard synchronization", status: "complete" },
      ] })}>start deletion</button>
    <button onClick={() => operations.update("delete:abc", { status: "success", message: "Cleanup completed.", monitorPath: undefined })}>finish deletion</button>
  </>;
}

it("shows one deduplicated center modal with separate cleanup stages", () => {
  render(<OperationNotificationProvider><Controls /></OperationNotificationProvider>);
  fireEvent.click(screen.getByRole("button", { name: "start deletion" }));
  fireEvent.click(screen.getByRole("button", { name: "start deletion" }));
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByText("PostgreSQL cleanup")).toBeVisible();
  expect(screen.getByText("Neo4j graph cleanup")).toBeVisible();
  expect(screen.getByText("Retrying")).toBeVisible();
  expect(screen.getByText("Dashboard synchronization")).toBeVisible();
  expect(screen.getByRole("button", { name: "Continue in Background" })).toBeVisible();
});

it("keeps work in the background after Continue in Background and does not reopen on completion", () => {
  render(<OperationNotificationProvider><Controls /></OperationNotificationProvider>);
  fireEvent.click(screen.getByRole("button", { name: "start deletion" }));
  fireEvent.click(screen.getByRole("button", { name: "Continue in Background" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "finish deletion" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
