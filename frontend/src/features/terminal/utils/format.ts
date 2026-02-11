export const inferPriceDecimals = (value: number): number => {
  const abs = Math.abs(value);
  if (!Number.isFinite(abs)) return 2;
  if (abs >= 100) return 2;
  if (abs >= 10) return 3;
  if (abs >= 1) return 4;
  if (abs >= 0.1) return 5;
  if (abs >= 0.01) return 6;
  return 8;
};

export const truncateToDecimals = (value: number, decimals: number): number => {
  if (!Number.isFinite(value)) return value;
  const safeDecimals = Math.max(0, Math.min(12, Math.trunc(decimals)));
  const factor = 10 ** safeDecimals;
  // Truncate (towards zero) to avoid rounding up in UI displays.
  return Math.trunc(value * factor) / factor;
};

export const formatAdaptivePrice = (
  value: number | null | undefined,
  opts?: { minDecimals?: number; maxDecimals?: number },
): string => {
  if (value === null || value === undefined) return '-';
  if (!Number.isFinite(value)) return '-';

  const maxDecimals =
    typeof opts?.maxDecimals === 'number'
      ? Math.max(0, Math.min(12, Math.trunc(opts.maxDecimals)))
      : inferPriceDecimals(value);
  const minDecimals =
    typeof opts?.minDecimals === 'number'
      ? Math.max(0, Math.min(maxDecimals, Math.trunc(opts.minDecimals)))
      : Math.min(2, maxDecimals);

  const truncated = truncateToDecimals(value, maxDecimals);
  return truncated.toLocaleString('en-US', {
    minimumFractionDigits: minDecimals,
    maximumFractionDigits: maxDecimals,
  });
};

export const parseNumberLoose = (value: string | number | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = value.replace(/[$,]/g, '').trim();
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
};

