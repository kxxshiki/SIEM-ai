import { AxiosError } from "axios";
import { afterEach, expect, it, vi } from "vitest";
import { api, getErrorMessage, TOKEN_KEY } from "./api";

const defaultAdapter = api.defaults.adapter;
afterEach(() => {
  api.defaults.adapter = defaultAdapter;
  localStorage.clear();
});

it("preserves an explicit logout token even if a new login has stored a session", async () => {
  localStorage.setItem(TOKEN_KEY, "new-token");
  api.defaults.adapter = vi.fn(async (config) => ({ config, data: {}, status: 200, statusText: "OK", headers: {} }));
  const result = await api.post("/auth/logout", null, { headers: { Authorization: "Bearer old-token" } });
  expect(result.config.headers.get("Authorization")).toBe("Bearer old-token");
});

it("preserves the current session when a request made with an old token returns 401", async () => {
  localStorage.setItem(TOKEN_KEY, "old-token");
  api.defaults.adapter = async (config) => {
    expect(config.headers.get("Authorization")).toBe("Bearer old-token");
    localStorage.setItem(TOKEN_KEY, "new-token");
    throw new AxiosError("expired", undefined, config, undefined, { config, data: {}, status: 401, statusText: "Unauthorized", headers: {} });
  };
  await expect(api.get("/auth/me")).rejects.toThrow("expired");
  expect(localStorage.getItem(TOKEN_KEY)).toBe("new-token");
});

it("extracts both string API errors and FastAPI validation errors", () => {
  const error = (detail: unknown) => Object.assign(new AxiosError("request failed"), { response: { data: { detail } } });
  expect(getErrorMessage(error("File is too large"))).toBe("File is too large");
  expect(getErrorMessage(error([{ msg: "Missing field" }]))).toBe("Missing field");
  expect(getErrorMessage(new AxiosError("offline"))).toMatch(/cannot reach the backend/i);
});
