export function adminOverviewKey(days = "1", threatType = "", country = "", status = "") {
  return `admin-command-${JSON.stringify([days, threatType, country, status])}`;
}
