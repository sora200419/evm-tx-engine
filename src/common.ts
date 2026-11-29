const clean = (text: string) => text.split("\n")[0].replace(/\b\w+:\/\/\S+/g, "[url]").slice(0, 200);

/**
 * Only the name, first line and the node's one-line reason (viem's `details`): whole client errors
 * can carry URLs, headers and request bodies.
 */
export function describe(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const details = (err as { details?: unknown }).details;
  const reason = typeof details === "string" && details ? ` (${clean(details)})` : "";
  return `${err.name}: ${clean(err.message)}${reason}`;
}

/** Rejects if `work` has not settled in time. The work itself is not cancelled. */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const CLOCK = Symbol("CLOCK");
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };
