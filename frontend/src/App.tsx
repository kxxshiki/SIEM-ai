import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import ParticleNetworkBackground from "@/components/auth/ParticleNetworkBackground";
import PageSkeleton from "@/components/PageSkeleton";
import { PublicOnly, RequireAdmin, RequireAuth, RequireRoles } from "@/components/routing/guards";
import Login from "@/pages/Login";
import Register from "@/pages/Register";
import PhoneLogin from "@/pages/PhoneLogin";
import VerifyAccount from "@/pages/VerifyAccount";
import VerifyEmailLink from "@/pages/VerifyEmailLink";
import ForgotPassword from "@/pages/ForgotPassword";
import ResetPassword from "@/pages/ResetPassword";
import OAuthCallback from "@/pages/OAuthCallback";
import { preloadAdminSecurityAlerts, preloadAIAnalysis, preloadMITREAnalysis, preloadReports } from "@/lib/prefetch";
import { useAuth } from "@/context/AuthContext";

// Loaded on demand and prefetched from the login page
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const Alerts = lazy(() => import("@/pages/Alerts"));
const UploadLogs = lazy(() => import("@/pages/UploadLogs"));
const Reports = lazy(preloadReports);
const ThreatGraph = lazy(() => import("@/pages/ThreatGraph"));
const Approvals = lazy(() => import("@/pages/Approvals"));
const AdminSecurityAlerts = lazy(preloadAdminSecurityAlerts);
const ConnectedAccounts = lazy(() => import("@/pages/ConnectedAccounts"));
const SettingsPage = lazy(() => import("@/pages/Settings"));
const PasswordSecurity = lazy(() => import("@/pages/PasswordSecurity"));
const AccountInformation = lazy(() => import("@/pages/AccountInformation"));
const AccountSessions = lazy(() => import("@/pages/AccountSessions"));
const PasswordChangeConfirm = lazy(() => import("@/pages/PasswordChangeConfirm"));
const Feedback = lazy(() => import("@/pages/Feedback"));
const AdminFeedback = lazy(() => import("@/pages/AdminFeedback"));
const Spam = lazy(() => import("@/pages/Spam"));
const Notifications = lazy(() => import("@/pages/Notifications"));
const AIAnalysis = lazy(preloadAIAnalysis);
const MITREAnalysis = lazy(preloadMITREAnalysis);
const DetectionRules = lazy(() => import("@/pages/DetectionRules"));
const AdminSystemSettings = lazy(() => import("@/pages/AdminSystemSettings"));

export default function App() {
  const { user } = useAuth();
  return (
    <div className="relative isolate min-h-screen">
      <ParticleNetworkBackground animate={user?.role !== "admin"} />

      {/* Keep all routes above the background canvas */}
      <div className="relative z-10">
        <Suspense fallback={<PageSkeleton />}>
          <Routes>
            <Route path="/login" element={<PublicOnly><Login key="user-login" /></PublicOnly>} />
            <Route path="/admin/login" element={<PublicOnly><Login key="admin-login" adminMode /></PublicOnly>} />
            <Route path="/login/phone" element={<PublicOnly><PhoneLogin /></PublicOnly>} />
            <Route path="/register" element={<PublicOnly><Register /></PublicOnly>} />
            <Route path="/verify" element={<PublicOnly><VerifyAccount /></PublicOnly>} />
            <Route path="/forgot-password" element={<PublicOnly><ForgotPassword /></PublicOnly>} />
            <Route path="/verify-email" element={<VerifyEmailLink />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/oauth/callback" element={<OAuthCallback />} />
            <Route path="/account/password/confirm" element={<PasswordChangeConfirm />} />

            <Route element={<RequireAuth />}>
              <Route path="/" element={<Dashboard />} />

              <Route element={<RequireRoles roles={["user", "admin", "analyst"]} />}>
                <Route path="/upload-logs" element={<UploadLogs />} />
                <Route path="/upload" element={<UploadLogs />} />
                <Route path="/sources" element={<UploadLogs />} />
                <Route path="/alerts" element={<Alerts />} />
                <Route path="/reports" element={
                  <Suspense fallback={
                    <div className="w-full min-w-0 space-y-5" aria-busy="true">
                      <div>
                        <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-muted-foreground">Security intelligence</p>
                        <h1 className="mt-1 text-2xl font-bold tracking-tight">Security Reports</h1>
                        <p role="status" className="mt-1 text-sm text-muted-foreground">Loading report controls…</p>
                      </div>
                      <div aria-hidden="true" className="h-24 rounded-2xl border bg-card" />
                      <div aria-hidden="true" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
                        {Array.from({ length: 6 }, (_, index) => <div key={index} className="h-24 rounded-2xl border bg-card" />)}
                      </div>
                    </div>
                  }>
                    <Reports admin={user?.role === "admin"} />
                  </Suspense>
                } />
                <Route path="/threat-graph" element={<ThreatGraph />} />
              </Route>

              <Route element={<RequireRoles roles={["user", "admin"]} />}>
                <Route path="/spam/*" element={<Spam />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/settings/security" element={<PasswordSecurity />} />
                <Route path="/settings/information" element={<AccountInformation />} />
                <Route path="/settings/sessions" element={<AccountSessions />} />
                <Route path="/feedback" element={<Feedback />} />
                <Route element={<RequireRoles roles={["user"]} />}><Route path="/notifications" element={<Notifications />} /></Route>
                <Route path="/account/connections" element={<ConnectedAccounts />} />
              </Route>

              <Route element={<RequireRoles roles={["admin", "analyst"]} />}>
                <Route path="/ai-analysis" element={<AIAnalysis />} />
                <Route path="/mitre" element={<MITREAnalysis />} />
                <Route path="/detection-rules" element={<DetectionRules />} />
              </Route>

              <Route element={<RequireAdmin />}>
                <Route path="/admin/dashboard" element={<Dashboard />} />
                <Route path="/admin/approvals" element={<Approvals />} />
                <Route path="/admin/security-alerts" element={<AdminSecurityAlerts />} />
                <Route path="/admin/settings" element={<AdminSystemSettings />} />
                <Route path="/admin/feedback" element={<AdminFeedback />} />
              </Route>
            </Route>

            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </div>
    </div>
  );
}
