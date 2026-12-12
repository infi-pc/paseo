// The binary decoder and lean Node client must stay free of runtime schema dependencies.
import type { ChangeBreakdown } from "./diff-stat.js";

export const PRODUCTION_CATEGORIES = [
  "code",
  "components",
  "styles",
  "ci",
  "tooling",
  "otherCode",
] as const;
export const CHANGE_CATEGORIES = [
  ...PRODUCTION_CATEGORIES,
  "config",
  "comments",
  "docs",
  "tests",
  "generated",
  "formatting",
  "blank",
  "other",
] as const;
export type ChangeCategory = (typeof CHANGE_CATEGORIES)[number];
export function emptyChangeBreakdown(): ChangeBreakdown {
  const zero = () => ({ additions: 0, deletions: 0 });
  return {
    code: zero(),
    components: zero(),
    styles: zero(),
    ci: zero(),
    config: zero(),
    tooling: zero(),
    otherCode: zero(),
    comments: zero(),
    docs: zero(),
    tests: zero(),
    generated: zero(),
    formatting: zero(),
    blank: zero(),
    other: zero(),
    commentsIncluded: zero(),
  };
}
