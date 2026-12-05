import { type Answer, sendJson } from "./http.ts";
import { isObject, numberField, stringField, stringRecordField, booleanField } from "./json.ts";

/** Where and as whom to call Tidegate. */
export interface Tidegate {
  readonly url: string;
  readonly organization: string;
  readonly key: string;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

/** A budget's refusal, as Tidegate names it. Nothing was charged. */
export interface Denial {
  readonly budget: string;
  /** Tidegate's own sentence about it; its wording may change. */
  readonly message: string;
  /** The split label values the budget counted the job under, if it splits. */
  readonly split: Readonly<Record<string, string>>;
  /** When the budget's current window ends, in epoch milliseconds. */
  readonly windowEnd: number;
  /** What `limit`, `spent` and `requested` count: the meter's units, or micro-dollars. */
  readonly unit: "units" | "microdollars";
  readonly limit: number;
  readonly spent: number;
  readonly requested: number;
  readonly frozen: boolean;
}

export type ReserveResult =
  | { readonly _tag: "Granted" }
  | { readonly _tag: "Denied"; readonly denial: Denial }
  /** The id is held already, with other quantities or labels, or by another key's app. */
  | { readonly _tag: "Conflict" }
  /**
   * Tidegate refused the request itself, before any budget decided: a revoked key, an unknown
   * meter, a malformed request. A mistake in the workflow's setup, not Tidegate being away.
   */
  | { readonly _tag: "Refused"; readonly reason: string }
  /** Tidegate gave no decision: unreachable, overloaded, or an answer this action doesn't expect. */
  | { readonly _tag: "Unavailable"; readonly reason: string };

export type SettleResult =
  | { readonly _tag: "Settled" }
  /** Settled before with other quantities, by this job's earlier try or something else. */
  | { readonly _tag: "AlreadySettled" }
  | { readonly _tag: "Failed"; readonly reason: string };

export interface ReserveRequest {
  readonly id: string;
  readonly quantities: Readonly<Record<string, number>>;
  readonly labels: Readonly<Record<string, string>>;
}

export interface SettleRequest {
  readonly id: string;
  readonly quantities: Readonly<Record<string, number>>;
}

/** Reserves, retrying what fails in passing: the same id never charges twice. */
export async function reserve(tidegate: Tidegate, request: ReserveRequest): Promise<ReserveResult> {
  const answer = await post(tidegate, "reservations", request);
  if (answer._tag === "Unreachable") return { _tag: "Unavailable", reason: answer.reason };
  if (answer.status === 200) return { _tag: "Granted" };
  if (answer.status === 429 && tagOf(answer.body) === "Denied") {
    const denial = readDenial(answer.body);
    if (denial !== null) return { _tag: "Denied", denial };
  }
  if (answer.status === 409 && tagOf(answer.body) === "ReservationConflict")
    return { _tag: "Conflict" };
  // Every other 4xx but the load gate's 429 is Tidegate refusing the request as sent, which
  // retrying, or waiting for Tidegate to come back, won't change.
  if (answer.status >= 400 && answer.status < 500 && answer.status !== 429)
    return { _tag: "Refused", reason: describeAnswer(answer) };
  return { _tag: "Unavailable", reason: describeAnswer(answer) };
}

/** Settles, retrying what fails in passing: the same quantities never settle twice. */
export async function settle(tidegate: Tidegate, request: SettleRequest): Promise<SettleResult> {
  const answer = await post(tidegate, "settlements", request);
  if (answer._tag === "Unreachable") return { _tag: "Failed", reason: answer.reason };
  if (answer.status === 200) return { _tag: "Settled" };
  if (answer.status === 409 && tagOf(answer.body) === "AlreadySettled")
    return { _tag: "AlreadySettled" };
  return { _tag: "Failed", reason: describeAnswer(answer) };
}

function post(tidegate: Tidegate, resource: string, body: unknown): Promise<Answer> {
  return sendJson({
    method: "POST",
    url: `${tidegate.url}/tenants/${encodeURIComponent(tidegate.organization)}/${resource}`,
    headers: { Authorization: `Bearer ${tidegate.key}`, Accept: "application/json" },
    body,
    // Tidegate's own trouble, or the load gate turning the key's call away for now; a denial is
    // a 429 too, but a decision, not trouble.
    retryable: (status, answer) =>
      status >= 500 || (status === 429 && tagOf(answer) === "TooManyRequests"),
    sleep: tidegate.sleep,
  });
}

function tagOf(body: unknown): string | null {
  return isObject(body) ? stringField(body, "_tag") : null;
}

function readDenial(body: unknown): Denial | null {
  if (!isObject(body)) return null;
  const budget = stringField(body, "budget");
  const unit = stringField(body, "unit");
  const limit = numberField(body, "limit");
  const spent = numberField(body, "spent");
  const requested = numberField(body, "requested");
  const window = body.window;
  const windowEnd = isObject(window) ? numberField(window, "end") : null;
  if (
    budget === null ||
    (unit !== "units" && unit !== "microdollars") ||
    limit === null ||
    spent === null ||
    requested === null ||
    windowEnd === null
  ) {
    return null;
  }
  return {
    budget,
    message: stringField(body, "message") ?? `Budget ${budget} refused the job.`,
    split: stringRecordField(body, "split") ?? {},
    windowEnd,
    unit,
    limit,
    spent,
    requested,
    frozen: booleanField(body, "frozen") ?? false,
  };
}

/** An answer that isn't one the caller handles, for the log: its status, `_tag`, and message. */
function describeAnswer(answer: Extract<Answer, { _tag: "Answered" }>): string {
  const tag = tagOf(answer.body);
  const message = isObject(answer.body) ? stringField(answer.body, "message") : null;
  return [`HTTP ${answer.status}`, tag, message].filter((part) => part !== null).join(": ");
}
