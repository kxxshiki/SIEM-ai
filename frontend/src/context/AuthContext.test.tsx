import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "./AuthContext";
import { TOKEN_KEY } from "@/lib/api";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", () => ({ api, TOKEN_KEY: "siem-token", AUTH_REQUEST_TIMEOUT_MS: 15000 }));

function SessionView() {
  const { user, logout, loginWithToken } = useAuth();
  return <><output>{user?.username ?? "Signed out"}</output>
    <button onClick={logout}>Sign out</button>
    <button onClick={() => loginWithToken({ access_token: "new-token", token_type: "bearer", username: "new-user", role: "user" })}>Switch account</button></>;
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  localStorage.setItem(TOKEN_KEY, "old-token");
  localStorage.setItem("siem_user", JSON.stringify({ username: "old-user", role: "admin" }));
  api.post.mockResolvedValue({});
});

it.each([
  { action: "Sign out", resolved: "Signed out", token: null },
  { action: "Switch account", resolved: "new-user", token: "new-token" },
])("ignores an earlier session lookup that resolves after $action", async ({ action, resolved, token }) => {
  let finish!: (value: unknown) => void;
  api.get.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  render(<AuthProvider><SessionView /></AuthProvider>);
  expect(api.get).toHaveBeenCalledWith("/auth/me", { timeout: 15000 });
  await userEvent.click(screen.getByRole("button", { name: action }));
  await act(async () => finish({ data: { username: "old-user", role: "admin" } }));
  expect(screen.getByRole("status")).toHaveTextContent(resolved);
  expect(localStorage.getItem(TOKEN_KEY)).toBe(token);
});
