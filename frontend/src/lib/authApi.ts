import axios, { AxiosError } from "axios";
import { api, AUTH_REQUEST_TIMEOUT_MS } from "@/lib/api";
import type { LoginResponse } from "@/types";

export type NextStep = "verify_email" | "verify_phone" | "awaiting_approval" | "done";

export interface RegisterInput {
  username: string;
  full_name?: string;
  email: string;
  password: string;
  confirm_password: string;
  email_proof: string;
}
export interface RegisterResult {
  message: string;
  verification_token: string;
  next_step: NextStep;
}
export interface VerificationStatus {
  status: string;
  email_verified: boolean;
  phone_verified: boolean;
  email_masked: string;
  phone_masked: string;
  next_step: NextStep;
}
export interface VerifyResult {
  verified: boolean;
  next_step: NextStep;
  message: string;
}
export interface MessageResult {
  message: string;
}
export interface LoginChallenge {
  challenge_token: string;
  email_masked: string;
  expires_in: number;
  message: string;
}
export interface PendingUser {
  id: number;
  username: string;
  full_name: string | null;
  email: string;
  phone_e164: string | null;
  created_at: string | null;
}

export interface AnalystRoleCandidate {
  id: number;
  username: string;
  full_name: string | null;
  email: string;
  email_verified_at: string;
  created_at: string | null;
}

export interface ManagedUser {
  id: number;
  username: string;
  full_name: string | null;
  email: string;
  role: "user" | "admin" | "analyst";
  status: string;
  email_verified_at: string | null;
  created_at: string | null;
}
export interface AdminAuditEvent { id: number; user: string; action: string; target: string | null; timestamp: string | null }

/**
 * Separate axios client for the public auth pages. It reuses the base URL of the
 * main client but not its interceptors, so a wrong code or an expired verification
 * token can never trigger the app-wide "session expired" handling.
 */
const client = axios.create({
  baseURL: api.defaults.baseURL ?? "/api/v1",
  timeout: 15000,
});

/**
 * Short-lived, low-privilege token used only for the verification steps.
 * Kept in memory only (never in browser storage). A page refresh loses it;
 * signing in again returns a new one while the account is still pending.
 */
let verificationToken: string | null = null;
export function setVerificationToken(token: string | null): void {
  verificationToken = token;
}
export function getVerificationToken(): string | null {
  return verificationToken;
}
export function hasVerificationToken(): boolean {
  return getVerificationToken() !== null;
}
function verificationHeaders(): Record<string, string> {
  return verificationToken ? { Authorization: `Bearer ${verificationToken}` } : {};
}

// ---------- errors ----------
export interface ApiProblem {
  status: number; // 0 = no response from server
  code?: string;
  message: string;
  retryAfter?: number;
  detail?: Record<string, unknown>;
}

export function formatWait(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export function toProblem(
  err: unknown,
  fallback = "Something went wrong. Please try again."
): ApiProblem {
  if (!axios.isAxiosError(err)) return { status: 0, message: fallback };
  const e = err as AxiosError<{ detail?: unknown }>;

  if (!e.response) {
    return {
      status: 0,
      code: e.code === "ECONNABORTED" ? "timeout" : "network",
      message:
        e.code === "ECONNABORTED"
          ? "Server error: the request timed out. Please try again."
          : "Network error: cannot reach the server. Check your connection and try again.",
    };
  }

  const status = e.response.status;
  const header = Number(e.response.headers?.["retry-after"]);
  const retryAfter = Number.isFinite(header) && header > 0 ? header : undefined;
  const detail = e.response.data?.detail;

  let message = fallback;
  let code: string | undefined;
  let extra: Record<string, unknown> | undefined;

  if (typeof detail === "string") {
    message = detail;
  } else if (Array.isArray(detail)) {
    const parts = detail
      .map((item) =>
        item && typeof item === "object" && "msg" in item
          ? String((item as { msg: unknown }).msg).replace(/^Value error,\s*/i, "")
          : ""
      )
      .filter(Boolean);
    if (parts.length) message = parts.join(". ");
  } else if (detail && typeof detail === "object") {
    extra = detail as Record<string, unknown>;
    if (typeof extra.code === "string") code = extra.code;
    if (typeof extra.message === "string") message = extra.message;
  }

  if (status === 429 && retryAfter) {
    const recovery = message.includes("password recovery") ? " You can also use password recovery." : "";
    message = `Too many attempts. Try again in ${formatWait(retryAfter)}.${recovery}`;
  } else if (status >= 500) {
    message = "Server error: the request could not be completed. Please try again shortly.";
  }

  return { status, code, message, retryAfter, detail: extra };
}

// ---------- registration and verification ----------
async function submitPassword<T>(path: string, username: string, password: string): Promise<T> {
  const body = new URLSearchParams();
  body.set("username", username);
  body.set("password", password);
  const res = await client.post<T>(path, body, {
    timeout: AUTH_REQUEST_TIMEOUT_MS,
    withCredentials: true,
  });
  return res.data;
}

export function beginEmailLogin(username: string, password: string): Promise<LoginChallenge> {
  return submitPassword("/auth/login", username, password);
}

export function loginAdmin(username: string, password: string): Promise<LoginResponse> {
  return submitPassword("/auth/admin/login?include_dashboard=true", username, password);
}

export async function verifyLoginEmailOtp(challenge: LoginChallenge, code: string): Promise<LoginResponse> {
  const res = await client.post<LoginResponse>("/auth/login/verify", { code }, {
    headers: { "X-Login-Challenge": challenge.challenge_token },
    withCredentials: true,
  });
  return res.data;
}

export async function resendLoginEmailOtp(challenge: LoginChallenge): Promise<LoginChallenge> {
  const res = await client.post<LoginChallenge>("/auth/login/resend", { token: challenge.challenge_token });
  return res.data;
}

export async function registerAccount(input: RegisterInput): Promise<RegisterResult> {
  const res = await client.post<RegisterResult>("/auth/register", input);
  return res.data;
}

export async function getVerificationStatus(): Promise<VerificationStatus> {
  const res = await client.get<VerificationStatus>("/auth/verification-status", {
    headers: verificationHeaders(),
  });
  return res.data;
}

export async function verifyEmailOtp(code: string): Promise<VerifyResult> {
  const res = await client.post<VerifyResult>(
    "/auth/verify-email-otp",
    { code },
    { headers: verificationHeaders() }
  );
  return res.data;
}

export async function verifyEmailLink(token: string): Promise<VerifyResult> {
  const res = await client.post<VerifyResult>("/auth/verify-email-link", { token });
  return res.data;
}

export async function resendEmail(): Promise<MessageResult> {
  const res = await client.post<MessageResult>("/auth/resend-email", null, {
    headers: verificationHeaders(),
  });
  return res.data;
}

export async function sendPhoneOtp(): Promise<MessageResult> {
  const res = await client.post<MessageResult>("/auth/send-phone-otp", null, {
    headers: verificationHeaders(),
  });
  return res.data;
}

export async function verifyPhoneOtp(code: string): Promise<VerifyResult> {
  const res = await client.post<VerifyResult>(
    "/auth/verify-phone-otp",
    { code },
    { headers: verificationHeaders() }
  );
  return res.data;
}

// ---------- password reset ----------
export async function forgotPassword(email: string): Promise<MessageResult> {
  const res = await client.post<MessageResult>("/auth/forgot-password", { email });
  return res.data;
}

export async function validateResetToken(token: string): Promise<{ valid: boolean }> {
  const res = await client.post<{ valid: boolean }>("/auth/validate-reset-token", { token });
  return res.data;
}

export async function recoverEmailLogin(token: string): Promise<{ portal: "admin" | "user" }> {
  const res = await client.post<{ portal: "admin" | "user" }>(
    "/auth/login/recovery", { token }, { withCredentials: true },
  );
  return res.data;
}

export async function resetPassword(input: {
  token: string;
  new_password: string;
  confirm_password: string;
}): Promise<MessageResult> {
  const res = await client.post<MessageResult>("/auth/reset-password", input, { withCredentials: true });
  return res.data;
}

// ---------- admin approval (uses the normal logged-in client) ----------
export async function listPendingUsers(signal?: AbortSignal): Promise<PendingUser[]> {
  const res = await api.get<PendingUser[]>("/auth/admin/pending-users", { signal });
  return res.data;
}
export async function approveUser(id: number): Promise<MessageResult> {
  const res = await api.post<MessageResult>(`/auth/admin/users/${id}/approve`);
  return res.data;
}
export async function rejectUser(id: number): Promise<MessageResult> {
  const res = await api.post<MessageResult>(`/auth/admin/users/${id}/reject`);
  return res.data;
}
export async function listAnalystRoleCandidates(): Promise<AnalystRoleCandidate[]> {
  const res = await api.get<AnalystRoleCandidate[]>("/auth/admin/analyst-user-candidates");
  return res.data;
}
export async function convertAnalystToUser(id: number): Promise<MessageResult> {
  const res = await api.post<MessageResult>(`/auth/admin/users/${id}/convert-to-user`);
  return res.data;
}
export async function listManagedUsers(signal?: AbortSignal): Promise<ManagedUser[]> {
  const res = await api.get<ManagedUser[]>("/auth/admin/users", { signal });
  return res.data;
}
export async function listAdminAuditLog(): Promise<AdminAuditEvent[]> {
  const res = await api.get<AdminAuditEvent[]>("/auth/admin/audit-log");
  return res.data;
}
export async function createAdminAccount(input: {
  username: string; email: string; password: string; confirm_password: string;
}): Promise<ManagedUser> {
  const res = await api.post<ManagedUser>("/auth/admin/users", input);
  return res.data;
}
export async function setManagedUserStatus(id: number, status: "active" | "disabled"): Promise<MessageResult> {
  const res = await api.post<MessageResult>(`/auth/admin/users/${id}/status`, null, { params: { status } });
  return res.data;
}
export async function deleteManagedUser(id: number): Promise<void> {
  await api.delete(`/auth/admin/users/${id}`);
}
export async function changeUsername(input: { username: string; current_password: string }): Promise<LoginResponse> {
  const res = await api.post<LoginResponse>("/auth/account/username", input);
  return res.data;
}
export async function changePasswordWithCurrent(input: {
  current_password: string; new_password: string; confirm_password: string;
}): Promise<MessageResult> {
  const res = await api.post<MessageResult>("/auth/account/password", input);
  return res.data;
}

// ---------- register page: prove the email first ----------
export async function sendSignupEmailCode(email: string): Promise<MessageResult> {
  const res = await client.post<MessageResult>("/auth/register/send-email-code", { email });
  return res.data;
}

export async function verifySignupEmailCode(
  email: string,
  code: string
): Promise<{ email_proof: string; expires_in: number }> {
  const res = await client.post<{ email_proof: string; expires_in: number }>(
    "/auth/register/verify-email-code",
    { email, code }
  );
  return res.data;
}

// ---------- sign-in options and SMS sign-in ----------
export interface AuthOptions {
  google: boolean;
  github: boolean;
  phone_login: boolean;
}

export async function getAuthOptions(): Promise<AuthOptions> {
  const res = await client.get<AuthOptions>("/auth/options");
  return res.data;
}

export async function sendPhoneLoginCode(phone: string): Promise<MessageResult> {
  const res = await client.post<MessageResult>("/auth/phone-login/send", { phone });
  return res.data;
}

export async function verifyPhoneLoginCode(phone: string, code: string): Promise<LoginResponse> {
  const res = await client.post<LoginResponse>("/auth/phone-login/verify", { phone, code });
  return res.data;
}

// ---------- Google / GitHub sign-in ----------
export type OAuthProvider = "google" | "github";
export interface OAuthIdentity {
  provider: OAuthProvider;
  email: string | null;
}

export async function getOAuthProviders(): Promise<Record<OAuthProvider, boolean>> {
  const res = await client.get<Record<OAuthProvider, boolean>>("/auth/oauth/providers");
  return res.data;
}

/** The browser must NAVIGATE to this URL (not fetch it), so the provider can take over. */
export function oauthStartUrl(provider: OAuthProvider, linkTicket?: string): string {
  const base = new URL(api.defaults.baseURL ?? "/api/v1", window.location.origin);
  const url = new URL(`${base.pathname.replace(/\/$/, "")}/auth/oauth/${provider}/start`, base.origin);
  if (linkTicket) url.searchParams.set("link_ticket", linkTicket);
  return url.toString();
}

export async function exchangeOAuthCode(code: string): Promise<LoginResponse> {
  const res = await client.post<LoginResponse>("/auth/oauth/exchange", { token: code });
  return res.data;
}

export async function createLinkTicket(provider: OAuthProvider): Promise<string> {
  const res = await api.post<{ ticket: string }>(`/auth/oauth/${provider}/link-ticket`);
  return res.data.ticket;
}

export async function listIdentities(): Promise<OAuthIdentity[]> {
  const res = await api.get<OAuthIdentity[]>("/auth/oauth/identities");
  return res.data;
}

export interface AccountSession {
  id: string;
  user_agent: string | null;
  ip_address: string | null;
  created_at: string;
  expires_at: string;
  current: boolean;
}

export async function requestPasswordChange(input: {
  email: string;
  new_password: string;
  confirm_password: string;
}): Promise<MessageResult> {
  const res = await api.post<MessageResult>("/auth/password-change/request", input);
  return res.data;
}

export async function confirmPasswordChange(token: string): Promise<MessageResult> {
  const res = await client.post<MessageResult>("/auth/password-change/confirm", { token });
  return res.data;
}

export async function listAccountSessions(): Promise<AccountSession[]> {
  const res = await api.get<AccountSession[]>("/auth/sessions");
  return res.data;
}

export async function revokeAccountSession(sessionId: string): Promise<MessageResult> {
  const res = await api.delete<MessageResult>(`/auth/sessions/${encodeURIComponent(sessionId)}`);
  return res.data;
}
