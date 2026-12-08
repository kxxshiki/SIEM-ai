export type EvidenceBucket = { date: string; count: number; unit: "hour" | "day" | "month" | "year" };

export function bucketLabel(point: EvidenceBucket, detail = false): string {
  const options: Intl.DateTimeFormatOptions = { timeZone: "UTC" };
  if (point.unit === "hour") {
    options.hour = "2-digit";
    options.minute = "2-digit";
  }
  if (point.unit === "day" || (point.unit === "hour" && detail)) options.day = "numeric";
  if (point.unit !== "year" && (point.unit !== "hour" || detail)) options.month = "short";
  if (point.unit === "month" || point.unit === "year" || detail) options.year = "numeric";
  return new Date(point.date).toLocaleString(undefined, options) + (detail ? " UTC" : "");
}
