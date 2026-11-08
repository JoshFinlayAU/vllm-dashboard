// Display only: figures are computed as decimals on the server and never summed here.
export function formatMoney(value: string, currency: string): string {
  const amount = Number(value);
  return new Intl.NumberFormat('en', {
    style: 'currency',
    currency,
    ...(amount !== 0 && Math.abs(amount) < 1
      ? { minimumSignificantDigits: 2, maximumSignificantDigits: 3 }
      : { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  }).format(amount);
}

export function formatDecimal(value: string | number, digits = 3): string {
  return new Intl.NumberFormat('en', { maximumFractionDigits: digits }).format(Number(value));
}

export function formatPercent(ratio: number): string {
  return new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 }).format(ratio);
}

const SMALLEST_SHOWN_RATIO = 0.001;

// Small but real coverage must not round to 0%, which would read as no history at all.
export function formatCoverage(ratio: number): string {
  return ratio > 0 && ratio < SMALLEST_SHOWN_RATIO ? 'Under 0.1%' : formatPercent(ratio);
}

export function formatTime(value: string | null): string {
  if (value === null) return 'never';
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value),
  );
}
