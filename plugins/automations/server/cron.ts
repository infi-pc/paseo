export interface ParsedCronExpression {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

interface FieldBounds {
  min: number;
  max: number;
  allowSevenAsSunday?: boolean;
}

function normalizeDow(value: number, allowSeven: boolean): number {
  return allowSeven && value === 7 ? 0 : value;
}

function parseIntStrict(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : null;
}

function parseCronSegment(segment: string, bounds: FieldBounds, target: Set<number>): void {
  const slashParts = segment.split("/");
  if (slashParts.length > 2) {
    throw new Error(`Invalid cron segment "${segment}"`);
  }
  const rangePart = slashParts[0]!;
  const stepPart = slashParts[1];
  let step = 1;
  if (stepPart !== undefined) {
    const parsedStep = parseIntStrict(stepPart);
    if (parsedStep === null || parsedStep <= 0) {
      throw new Error(`Invalid cron step "${stepPart}" in "${segment}"`);
    }
    step = parsedStep;
  }

  let start: number;
  let end: number;
  if (rangePart === "*") {
    start = bounds.min;
    end = bounds.max;
  } else if (rangePart.includes("-")) {
    const dashParts = rangePart.split("-");
    if (dashParts.length !== 2) {
      throw new Error(`Invalid cron range "${rangePart}"`);
    }
    const parsedStart = parseIntStrict(dashParts[0]!);
    const parsedEnd = parseIntStrict(dashParts[1]!);
    if (
      parsedStart === null ||
      parsedEnd === null ||
      parsedStart < bounds.min ||
      parsedEnd > bounds.max ||
      parsedStart > parsedEnd
    ) {
      throw new Error(`Out-of-bounds cron range "${rangePart}"`);
    }
    start = parsedStart;
    end = parsedEnd;
  } else {
    const single = parseIntStrict(rangePart);
    if (single === null || single < bounds.min || single > bounds.max) {
      throw new Error(`Out-of-bounds cron value "${rangePart}"`);
    }
    start = single;
    end = stepPart !== undefined ? bounds.max : single;
  }

  for (let val = start; val <= end; val += step) {
    target.add(normalizeDow(val, bounds.allowSevenAsSunday === true));
  }
}

function parseCronField(field: string, bounds: FieldBounds): Set<number> {
  const values = new Set<number>();
  for (const segment of field.split(",")) {
    if (!segment) throw new Error(`Empty cron segment in "${field}"`);
    parseCronSegment(segment, bounds, values);
  }
  if (values.size === 0) {
    throw new Error(`Cron field "${field}" matched no values`);
  }
  return values;
}

/**
 * Parses a standard 5-field cron expression (`minute hour dom month dow`).
 * Throws an Error if invalid.
 */
export function parseCronExpression(expression: string): ParsedCronExpression {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${expression}": expected 5 fields (minute hour day-of-month month day-of-week).`,
    );
  }
  const [minField, hourField, domField, monthField, dowField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    minutes: parseCronField(minField, { min: 0, max: 59 }),
    hours: parseCronField(hourField, { min: 0, max: 23 }),
    daysOfMonth: parseCronField(domField, { min: 1, max: 31 }),
    months: parseCronField(monthField, { min: 1, max: 12 }),
    daysOfWeek: parseCronField(dowField, { min: 0, max: 7, allowSevenAsSunday: true }),
    domWildcard: domField === "*",
    dowWildcard: dowField === "*",
  };
}

export function validateCronTimezone(timezone?: string): void {
  if (!timezone) return;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date(0));
  } catch (err) {
    throw new Error(`Invalid IANA timezone "${timezone}"`, { cause: err });
  }
}

interface CalendarParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function extractCalendarParts(date: Date, timezone?: string): CalendarParts {
  if (!timezone) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      weekday: date.getDay(),
    };
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const byType = new Map<string, string>();
  for (const part of parts) {
    byType.set(part.type, part.value);
  }
  const rawHour = Number(byType.get("hour") ?? "0");
  return {
    year: Number(byType.get("year") ?? "1970"),
    month: Number(byType.get("month") ?? "1"),
    day: Number(byType.get("day") ?? "1"),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(byType.get("minute") ?? "0"),
    weekday: WEEKDAY_MAP[byType.get("weekday") ?? "Sun"] ?? 0,
  };
}

/**
 * Formats a minute-precision deduplication key for a timestamp and optional timezone.
 */
export function formatCronMinuteKey(date: Date, timezone?: string): string {
  const parts = extractCalendarParts(date, timezone);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}@${timezone ?? "local"}`;
}

/**
 * Evaluates whether `date` matches a 5-field cron expression in the given optional IANA timezone.
 * Follows standard Vixie cron semantics when both day-of-month and day-of-week are restricted (OR).
 */
export function matchesCronExpression(expression: string, date: Date, timezone?: string): boolean {
  const parsed = parseCronExpression(expression);
  const parts = extractCalendarParts(date, timezone);
  if (!parsed.minutes.has(parts.minute)) return false;
  if (!parsed.hours.has(parts.hour)) return false;
  if (!parsed.months.has(parts.month)) return false;

  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.weekday);
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}
