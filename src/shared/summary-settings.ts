export const DEFAULT_SUMMARY_INTERVAL_SECONDS = 30;
export const MIN_SUMMARY_INTERVAL_SECONDS = 10;
export const MAX_SUMMARY_INTERVAL_SECONDS = 600;

export function isSummaryIntervalSeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_SUMMARY_INTERVAL_SECONDS &&
    value <= MAX_SUMMARY_INTERVAL_SECONDS
  );
}

export function normalizeSummaryInterval(value: unknown): number {
  return isSummaryIntervalSeconds(value)
    ? value
    : DEFAULT_SUMMARY_INTERVAL_SECONDS;
}
