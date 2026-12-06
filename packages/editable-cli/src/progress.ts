export const PROGRESS_LINE_PREFIX = "PASEO_ED_PROGRESS:";

interface EditableProgressEvent {
  step: string;
  message: string;
  pct?: number;
  slug?: string;
  timestamp: string;
}

export function emitProgress(
  enabled: boolean,
  event: Omit<EditableProgressEvent, "timestamp">,
): void {
  if (!enabled) return;
  const payload: EditableProgressEvent = {
    ...event,
    timestamp: new Date().toISOString(),
  };
  process.stderr.write(`${PROGRESS_LINE_PREFIX}${JSON.stringify(payload)}\n`);
}
