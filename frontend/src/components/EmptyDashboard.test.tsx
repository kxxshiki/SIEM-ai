import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import EmptyDashboard from "./EmptyDashboard";

const renderIt = (state: "checking" | "empty" | "failed") =>
  render(<EmptyDashboard state={state} />);

describe("EmptyDashboard", () => {
  it("shows dashes and no numbers while checking", () => {
    renderIt("checking");
    expect(screen.getAllByText("—")).toHaveLength(5);
    expect(screen.queryByText(/^\d+$/)).toBeNull();
    expect(screen.queryByText("No logs yet")).toBeNull();
  });

  it("explains the empty state and points to navigation upload", () => {
    renderIt("empty");
    expect(screen.getByText(/no logs uploaded yet/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /upload logs/i })).toBeNull();
  });
});
