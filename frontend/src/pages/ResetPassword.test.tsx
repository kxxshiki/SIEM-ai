import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { recoverEmailLogin, validateResetToken } from "@/lib/authApi";
import ResetPassword from "./ResetPassword";

vi.mock("@/lib/authApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authApi")>()),
  recoverEmailLogin: vi.fn(),
  validateResetToken: vi.fn(),
}));

it("uses the emailed link to return an administrator to sign-in without a new password", async () => {
  vi.mocked(validateResetToken).mockResolvedValue({ valid: true });
  vi.mocked(recoverEmailLogin).mockResolvedValue({ portal: "admin" });
  const user = userEvent.setup();

  render(
    <MemoryRouter initialEntries={["/reset-password?token=test-recovery-link"]}>
      <Routes>
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/admin/login" element={<h1>Admin sign-in</h1>} />
      </Routes>
    </MemoryRouter>,
  );

  await user.click(await screen.findByRole("button", { name: "Recover sign-in with my current password" }));
  expect(validateResetToken).toHaveBeenCalledWith("test-recovery-link");
  expect(recoverEmailLogin).toHaveBeenCalledWith("test-recovery-link");
  expect(await screen.findByRole("heading", { name: "Admin sign-in" })).toBeInTheDocument();
});
