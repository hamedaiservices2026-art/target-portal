// The team's split of a category total by (PAGO + average sales) ÷ 2 (Save and split by pack).
import { largestRemainder } from '../../shared/rounding';

export type SalesBench = { avg: number; pago: number };

/** (PAGO + average sales) ÷ 2, never below 0. */
export const mixWeight = (b: SalesBench | undefined): number => (b ? Math.max(0, ((b.pago ?? 0) + (b.avg ?? 0)) / 2) : 0);

/**
 * A total split between people by their weights (whole cases, adding up exactly); with no weight at all,
 * by the fallback (their cases now), else evenly.
 */
export function splitByWeights(total: number, weights: number[], fallback: number[]): number[] {
  const w = weights.some((x) => x > 0) ? weights : fallback.some((x) => x > 0) ? fallback : weights.map(() => 1);
  const per = largestRemainder(w.map((v, i) => ({ key: String(i), value: Math.max(0, v) })), Math.max(0, Math.round(total)));
  return w.map((_v, i) => per[String(i)] ?? 0);
}
