import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import VerifyAccount from "./VerifyAccount";

const auth = vi.hoisted(() => ({
  hasVerificationToken: vi.fn(), getVerificationStatus: vi.fn(), verifyEmailOtp: vi.fn(),
  resendEmail: vi.fn(), setVerificationToken: vi.fn(),
}));

vi.mock("@/lib/authApi", async (original) => ({ ...await original<typeof import("@/lib/authApi")>(), ...auth }));
vi.mock("@/components/auth/ParticleNetworkBackground", () => ({ default: () => null }));

const pending = { next_step: "verify_email", email_masked: "u***@example.com" };
const open = () => render(<MemoryRouter><VerifyAccount /></MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  auth.hasVerificationToken.mockReturnValue(true);
  auth.getVerificationStatus.mockResolvedValue(pending);
});

it("offers a named sign-in link when the verification session is missing", async () => {
  auth.hasVerificationToken.mockReturnValue(false);
  open();
  expect(await screen.findByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/login");
  expect(auth.getVerificationStatus).not.toHaveBeenCalled();
});

it("verifies a complete code and reloads the account status", async () => {
  auth.verifyEmailOtp.mockResolvedValue({ message: "Email confirmed" });
  auth.getVerificationStatus.mockResolvedValueOnce(pending).mockResolvedValueOnce({ next_step: "awaiting_approval" });
  const user = userEvent.setup();
  open();
  const code = await screen.findByLabelText("6-digit code");
  expect(screen.getByRole("button", { name: "Verify" })).toBeDisabled();
  await user.type(code, "318927");
  await user.click(screen.getByRole("button", { name: "Verify" }));
  expect(await screen.findByText("Waiting for approval")).toBeVisible();
  expect(auth.verifyEmailOtp).toHaveBeenCalledOnce();
  expect(auth.verifyEmailOtp).toHaveBeenCalledWith("318927");
});

it("shows resend confirmation and prevents an immediate second resend", async () => {
  auth.resendEmail.mockResolvedValue({ message: "Verification email sent" });
  open();
  await userEvent.click(await screen.findByRole("button", { name: "Resend email" }));
  expect(await screen.findByText("Verification email sent")).toBeVisible();
  expect(screen.getByRole("button", { name: /resend email \(/i })).toBeDisabled();
});
