/** What one JSON call came to, after any retries. */
export type Answer =
  | {
      readonly _tag: "Answered";
      readonly status: number;
      /** The parsed JSON body, or null for none or for a body that isn't JSON. */
      readonly body: unknown;
      /** The `Retry-After` header, in seconds, if it gave one. */
      readonly retryAfter: number | null;
    }
  | { readonly _tag: "Unreachable"; readonly reason: string };

export interface Call {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
  /** Whether an answer is worth asking for again: a server error, say, or a busy signal. */
  readonly retryable: (status: number, body: unknown) => boolean;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

/** How long to wait before each retry: four tries in all, about seven seconds of waiting. */
const BACKOFF_MS = [1_000, 2_000, 4_000];
/** The longest a server's `Retry-After` may stretch one wait. */
const MAX_WAIT_MS = 10_000;
/** The longest one try may take before it counts as unreachable. */
const TIMEOUT_MS = 10_000;

/**
 * Sends a JSON call, retrying what fails in passing: a lost connection, a timeout, or an answer
 * `retryable` accepts. Returns the last answer, or why the server couldn't be reached.
 * Only for calls that are safe to repeat.
 */
export async function sendJson(call: Call): Promise<Answer> {
  let last: Answer = { _tag: "Unreachable", reason: "no attempt was made" };
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt += 1) {
    if (attempt > 0) {
      const backoff = BACKOFF_MS[attempt - 1] ?? 0;
      const asked =
        last._tag === "Answered" && last.retryAfter !== null ? last.retryAfter * 1_000 : 0;
      await call.sleep(Math.min(Math.max(backoff, asked), MAX_WAIT_MS));
    }
    last = await sendOnce(call);
    if (last._tag === "Answered" && !call.retryable(last.status, last.body)) return last;
  }
  return last;
}

async function sendOnce(call: Call): Promise<Answer> {
  let response: Response;
  try {
    response = await fetch(call.url, {
      method: call.method,
      headers: {
        ...call.headers,
        ...(call.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { _tag: "Unreachable", reason: describe(error) };
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { _tag: "Unreachable", reason: describe(error) };
  }
  const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
  return {
    _tag: "Answered",
    status: response.status,
    body: parseJson(text),
    retryAfter: Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : null,
  };
}

function parseJson(text: string): unknown {
  if (text === "") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return null;
  }
}

/** An error's message, with its cause's, since `fetch` hides the useful part in the cause. */
export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}
