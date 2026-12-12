import { z } from "zod";

import {
  PRODUCTION_CATEGORIES,
  CHANGE_CATEGORIES,
  emptyChangeBreakdown,
} from "./change-breakdown.js";
export {
  PRODUCTION_CATEGORIES,
  CHANGE_CATEGORIES,
  emptyChangeBreakdown,
  type ChangeCategory,
} from "./change-breakdown.js";

export const LineStatSchema = z.object({ additions: z.number(), deletions: z.number() });
export type LineStat = z.infer<typeof LineStatSchema>;
export const ChangeBreakdownSchema = z.object({
  code: LineStatSchema,
  components: LineStatSchema,
  styles: LineStatSchema,
  ci: LineStatSchema,
  config: LineStatSchema,
  tooling: LineStatSchema,
  otherCode: LineStatSchema,
  comments: LineStatSchema,
  docs: LineStatSchema,
  tests: LineStatSchema,
  generated: LineStatSchema,
  formatting: LineStatSchema,
  blank: LineStatSchema,
  other: LineStatSchema,
  commentsIncluded: LineStatSchema,
});
export type ChangeBreakdown = z.infer<typeof ChangeBreakdownSchema>;
export const DiffStatSchema = LineStatSchema.extend({
  // COMPAT(changeBreakdown): added in v0.8.0, remove optional after 2027-03-10.
  breakdown: ChangeBreakdownSchema.optional(),
});
export type DiffStat = z.infer<typeof DiffStatSchema>;

export function productionStat(breakdown: ChangeBreakdown): LineStat {
  return sumLineStats(PRODUCTION_CATEGORIES.map((category) => breakdown[category]));
}

export function sumLineStats(stats: readonly LineStat[]): LineStat {
  return stats.reduce(
    (sum, stat) => ({
      additions: sum.additions + stat.additions,
      deletions: sum.deletions + stat.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
}

export function sumDiffStats(stats: readonly DiffStat[]): DiffStat {
  const total = sumLineStats(stats);
  if (stats.some((stat) => !stat.breakdown && stat.additions + stat.deletions > 0)) return total;
  const breakdown = emptyChangeBreakdown();
  for (const stat of stats) {
    if (!stat.breakdown) continue;
    for (const category of [...CHANGE_CATEGORIES, "commentsIncluded"] as const) {
      breakdown[category].additions += stat.breakdown[category].additions;
      breakdown[category].deletions += stat.breakdown[category].deletions;
    }
  }
  return { ...total, breakdown };
}
