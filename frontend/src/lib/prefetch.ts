let started = false;

export const preloadReports = () => import("@/pages/Reports");
export const preloadAIAnalysis = () => import("@/components/AIAnalysis");
export const preloadMITREAnalysis = () => import("@/pages/MITREAnalysis");
export const preloadAdminSecurityAlerts = () => import("@/pages/AdminSecurityAlerts");
export const preloadDashboard = () => import("@/pages/Dashboard");
export const preloadAlerts = () => import("@/pages/Alerts");
export const preloadUploadLogs = () => import("@/pages/UploadLogs");
export const preloadThreatGraph = () => import("@/pages/ThreatGraph");
export const preloadApprovals = () => import("@/pages/Approvals");
export const preloadSettings = () => import("@/pages/Settings");
export const preloadAccountInformation = () => import("@/pages/AccountInformation");
export const preloadAccountSessions = () => import("@/pages/AccountSessions");
export const preloadPasswordSecurity = () => import("@/pages/PasswordSecurity");
export const preloadFeedback = () => import("@/pages/Feedback");
export const preloadNotifications = () => import("@/pages/Notifications");
export const preloadSpam = () => import("@/pages/Spam");
export const preloadDetectionRules = () => import("@/pages/DetectionRules");
export const preloadAdminFeedback = () => import("@/pages/AdminFeedback");
export const preloadAdminSettings = () => import("@/pages/AdminSystemSettings");

export const portalPreloads: Record<string, () => Promise<unknown>> = {
  "/": preloadDashboard,
  "/admin/dashboard": preloadDashboard,
  "/upload-logs": preloadUploadLogs,
  "/alerts": preloadAlerts,
  "/spam": preloadSpam,
  "/reports": preloadReports,
  "/threat-graph": preloadThreatGraph,
  "/settings": preloadSettings,
  "/settings/security": preloadPasswordSecurity,
  "/settings/information": preloadAccountInformation,
  "/settings/sessions": preloadAccountSessions,
  "/feedback": preloadFeedback,
  "/notifications": preloadNotifications,
  "/admin/approvals": preloadApprovals,
  "/admin/feedback": preloadAdminFeedback,
  "/admin/settings": preloadAdminSettings,
  "/ai-analysis": preloadAIAnalysis,
  "/mitre": preloadMITREAnalysis,
  "/admin/security-alerts": preloadAdminSecurityAlerts,
  "/detection-rules": preloadDetectionRules,
};

export function prefetchApp(): void {
  if (started) return;
  started = true;
  // Start the dashboard chunk while the user enters credentials so the route
  // is ready as soon as the login request completes.
  void preloadDashboard();
  const load = () => {
    void preloadAlerts();
    void preloadUploadLogs();
  };
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (w.requestIdleCallback) w.requestIdleCallback(load, { timeout: 2000 });
  else window.setTimeout(load, 500);
}
