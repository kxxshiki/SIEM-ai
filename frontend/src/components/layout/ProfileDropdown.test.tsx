import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import ProfileDropdown from "./ProfileDropdown";

it.each(["admin", "user"] as const)("opens the %s profile with existing account links and sign-out", async (role) => {
  const signOut = vi.fn();
  const input = userEvent.setup();
  render(<MemoryRouter><ProfileDropdown user={{
    username: "example", full_name: "Example Member", email: "member@example.com", role,
  }} onSignOut={signOut} /><button>Outside</button></MemoryRouter>);

  const trigger = screen.getByRole("button", { name: "Account profile" });
  await input.click(trigger);
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  const panel = within(screen.getByRole("region", { name: "Account profile" }));
  expect(panel.getByText("Example Member")).toBeVisible();
  expect(panel.getByText("member@example.com")).toBeVisible();
  expect(panel.getByText(role)).toBeVisible();
  expect(panel.getByText(/current session/i)).toBeVisible();
  expect(panel.getByRole("link", { name: /My Profile/ })).toHaveAttribute("href", "/settings/information");
  expect(panel.getByRole("link", { name: /Account Preferences/ })).toHaveAttribute("href", "/settings");
  expect(panel.getByRole("link", { name: /Account Security/ })).toHaveAttribute("href", "/settings/security");
  await input.click(panel.getByRole("button", { name: "Sign Out" }));
  expect(signOut).toHaveBeenCalledOnce();
  await input.click(screen.getByRole("button", { name: "Outside" }));
  expect(trigger).toHaveAttribute("aria-expanded", "false");

  trigger.focus();
  await input.keyboard("{Enter}");
  await input.tab();
  expect(screen.getByRole("button", { name: "Close profile dropdown" })).toHaveFocus();
  await input.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});

it("keeps the hover dropdown open over its controls and closes on pointer exit", () => {
  render(<MemoryRouter><ProfileDropdown user={{ username: "member", role: "user" }} onSignOut={() => {}} /></MemoryRouter>);
  const trigger = screen.getByRole("button", { name: "Account profile" });
  // PointerEvent is not always implemented by jsdom. Supply the pointer type
  // on the native event used by React's enter/leave handlers.
  const over = new MouseEvent("pointerover", { bubbles: true });
  Object.defineProperty(over, "pointerType", { value: "mouse" });
  fireEvent(trigger, over);
  const panel = screen.getByRole("region", { name: "Account profile" });
  const leave = new MouseEvent("pointerout", { bubbles: true, relatedTarget: panel });
  Object.defineProperty(leave, "pointerType", { value: "mouse" });
  fireEvent(trigger, leave);
  expect(panel).toBeVisible();
  const outside = new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body });
  Object.defineProperty(outside, "pointerType", { value: "mouse" });
  fireEvent(panel, outside);
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});
