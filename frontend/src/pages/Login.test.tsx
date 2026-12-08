import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ begin: vi.fn(), admin: vi.fn(), verify: vi.fn(), resend: vi.fn(), loginWithToken: vi.fn() }));

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({ loginWithToken: mocks.loginWithToken, logout: vi.fn(), user: null, loading: false }),
}));
vi.mock("@/context/ThemeContext", () => ({ useTheme: () => ({ theme: "dark", toggle: vi.fn() }) }));
vi.mock("@/components/auth/ParticleNetworkBackground", () => ({ default: () => null }));
vi.mock("@/components/auth/OAuthButtons", () => ({ default: () => null }));
vi.mock("@/lib/prefetch", () => ({ prefetchApp: vi.fn() }));
vi.mock("@/lib/api", () => ({
  api: { defaults: { baseURL: "http://test/api/v1" }, get: vi.fn(), post: vi.fn() },
  TOKEN_KEY: "siem_token",
}));
vi.mock("@/lib/authApi", async () => {
  const actual = await vi.importActual<typeof import("@/lib/authApi")>("@/lib/authApi");
  return { ...actual, beginEmailLogin: mocks.begin, loginAdmin: mocks.admin, verifyLoginEmailOtp: mocks.verify, resendLoginEmailOtp: mocks.resend };
});

import Login from "./Login";

function axiosError(status: number, data: unknown) {
  return new AxiosError("fail", "ERR_BAD_REQUEST", undefined, undefined, {
    status, data, headers: {}, statusText: "", config: {},
  } as never);
}

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={["/login"]}>
      <Routes>
        <Route path="/login" element={<Login key="user-login" />} />
        <Route path="/admin/login" element={<Login key="admin-login" adminMode />} />
        <Route path="/admin/dashboard" element={<h1>Admin dashboard</h1>} />
        <Route path="/verify" element={<p>verify page</p>} />
      </Routes>
    </MemoryRouter>
  );
}

describe("Login page", () => {
  beforeEach(() => {
    mocks.begin.mockReset();
    mocks.admin.mockReset();
    mocks.verify.mockReset();
    mocks.resend.mockReset();
    mocks.loginWithToken.mockReset();
  });

  it("starts empty: hint text only, no values and no demo credentials", () => {
    renderLogin();
    const user = screen.getByLabelText("Username");
    const pass = screen.getByLabelText("Password");
    expect(user).toHaveValue("");
    expect(pass).toHaveValue("");
    expect(user).toHaveAttribute("placeholder", "Your username");
    expect(pass).toHaveAttribute("placeholder", "Password");
    expect(screen.queryByText(/admin123|analyst123|dev accounts/i)).toBeNull();
  });

  it("shows the SentinelSIEM name and the Create an account link", () => {
    renderLogin();
    expect(screen.getAllByText(/sentinelsiem/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Create an account" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Forgot Password?" })).toBeInTheDocument();
  });

  it("clears credentials when switching between user and admin login forms", async () => {
    renderLogin();
    await userEvent.type(screen.getByLabelText("Username"), "alice");
    await userEvent.type(screen.getByLabelText("Password"), "user-secret");

    await userEvent.click(screen.getByRole("link", { name: "Admin Login" }));
    expect(await screen.findByRole("heading", { name: "Admin Login" })).toBeInTheDocument();
    expect(screen.getByLabelText("Username")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveValue("");

    await userEvent.type(screen.getByLabelText("Username"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "admin-secret");
    await userEvent.click(screen.getByRole("link", { name: "Back to user login" }));
    expect(await screen.findByRole("heading", { name: "Back in Action" })).toBeInTheDocument();
    expect(screen.getByLabelText("Username")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveValue("");
  });

  it("shows validation errors and does not call the backend when empty", async () => {
    renderLogin();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByText("Enter your username.")).toBeInTheDocument();
    expect(screen.getByText("Enter your password.")).toBeInTheDocument();
    expect(mocks.begin).not.toHaveBeenCalled();
  });

  it("sends the trimmed username and the password", async () => {
    mocks.begin.mockResolvedValue({ challenge_token: "challenge", email_masked: "a***@gmail.com", expires_in: 300, message: "sent" });
    renderLogin();
    await userEvent.type(screen.getByLabelText("Username"), "  alice  ");
    await userEvent.type(screen.getByLabelText("Password"), "secret-value");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(mocks.begin).toHaveBeenCalledWith("alice", "secret-value"));
    expect(await screen.findByText(/a\*\*\*@gmail.com/)).toBeInTheDocument();
  });

  it("signs admins in with a password and skips the email challenge", async () => {
    const session = { username: "admin", role: "admin", access_token: "admin-token" };
    mocks.admin.mockResolvedValue(session);
    renderLogin();
    await userEvent.click(screen.getByRole("link", { name: "Admin Login" }));
    await userEvent.type(screen.getByLabelText("Username"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "admin-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in as admin" }));
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeVisible();
    expect(mocks.admin).toHaveBeenCalledWith("admin", "admin-password");
    expect(mocks.loginWithToken).toHaveBeenCalledWith(session);
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("shows a generic message for a 401", async () => {
    mocks.begin.mockRejectedValue(axiosError(401, { detail: "Incorrect username or password" }));
    renderLogin();
    await userEvent.type(screen.getByLabelText("Username"), "alice");
    await userEvent.type(screen.getByLabelText("Password"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect username or password.");
  });

  it("shows the server message when approval is pending", async () => {
    mocks.begin.mockRejectedValue(
      axiosError(403, { detail: { code: "approval_required", message: "Waiting for administrator approval." } })
    );
    renderLogin();
    await userEvent.type(screen.getByLabelText("Username"), "alice");
    await userEvent.type(screen.getByLabelText("Password"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Waiting for administrator approval.");
  });
});
