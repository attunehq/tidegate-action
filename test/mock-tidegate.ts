import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { text as readText } from "node:stream/consumers";
import { isObject } from "../src/json.ts";

// A stand-in for Tidegate's reserve and settle endpoints, keeping the state and rules the action
// relies on: bearer keys, the request rules (ids, quantities, labels), idempotent reserves and
// settlements, conflicts, one budget in units per meter, and the load gate's 429.

/** A fault the next request meets instead of an answer. */
export type Fault = "drop" | "unavailable" | "busy" | "unauthorized" | "unknown-meter";

export interface MockTidegateOptions {
  readonly organization: string;
  readonly key: string;
  /** A budget in units for each meter, by meter: its limit. */
  readonly limits?: Readonly<Record<string, number>>;
  /** Faults the next requests meet, in order, one each. */
  readonly faults?: Fault[];
  /** Called with each request as it arrives. */
  readonly onReceive?: (received: Received) => void;
}

export interface Received {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface Held {
  readonly quantities: Readonly<Record<string, number>>;
  readonly labels: Readonly<Record<string, string>>;
  settled: Readonly<Record<string, number>> | null;
}

export interface MockTidegate {
  readonly url: string;
  /** Every request that reached the server, faulted or not. */
  readonly received: Received[];
  /** Reservations held, by id. */
  readonly reservations: Map<string, Held>;
  /** Spend on each meter, after settlements. */
  readonly spent: Map<string, number>;
  readonly faults: Fault[];
  close(): Promise<void>;
}

const KEY = /^[A-Za-z0-9._:-]+$/;

export async function startMockTidegate(options: MockTidegateOptions): Promise<MockTidegate> {
  const received: Received[] = [];
  const reservations = new Map<string, Held>();
  const spent = new Map<string, number>();
  const faults = [...(options.faults ?? [])];

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const text = await readText(request);
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    const path = request.url ?? "";
    const arrived = { method: request.method ?? "", path, body };
    received.push(arrived);
    options.onReceive?.(arrived);
    const answer = (
      status: number,
      json: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) => {
      response.writeHead(status, { "Content-Type": "application/json", ...headers });
      response.end(JSON.stringify(json));
    };

    const fault = faults.shift();
    switch (fault) {
      case "drop":
        request.socket.destroy();
        return;
      case "unavailable":
        return answer(
          503,
          { _tag: "Unavailable", message: "Tidegate is busy.", code: "busy", retryAfter: 1 },
          { "Retry-After": "1" },
        );
      case "busy":
        return answer(
          429,
          { _tag: "TooManyRequests", message: "Too many calls at once.", retryAfter: 3 },
          { "Retry-After": "3" },
        );
      case "unauthorized":
        return answer(401, { _tag: "Unauthorized", message: "The key is missing or revoked." });
      case "unknown-meter":
        return answer(422, { _tag: "UnknownMeter", message: "No such meter.", meter: "m" });
      case undefined:
        break;
    }

    if (request.headers.authorization !== `Bearer ${options.key}`) {
      return answer(401, { _tag: "Unauthorized", message: "The key is missing or revoked." });
    }
    if (request.headers["content-type"] !== "application/json") {
      return answer(415, { _tag: "UnsupportedMediaType", message: "Send JSON." });
    }
    const prefix = `/tenants/${options.organization}/`;
    if (request.method !== "POST" || !path.startsWith(prefix)) {
      return answer(404, { _tag: "NotFound", message: `No route ${request.method} ${path}.` });
    }
    const parsed = parseRequest(body, path.endsWith("/reservations"));
    if (typeof parsed === "string") return answer(400, { _tag: "BadRequest", message: parsed });
    const { id, quantities, labels } = parsed;

    if (path === `${prefix}reservations`) {
      const held = reservations.get(id);
      if (held !== undefined) {
        return same(held.quantities, quantities) && same(held.labels, labels)
          ? answer(200, { id, reservedAt: 1 })
          : answer(409, {
              _tag: "ReservationConflict",
              message: `${id} is held with other quantities.`,
              id,
            });
      }
      for (const [meter, quantity] of Object.entries(quantities)) {
        const limit = options.limits?.[meter];
        const already = spent.get(meter) ?? 0;
        if (limit !== undefined && already + quantity > limit) {
          return answer(429, {
            _tag: "Denied",
            message: `budget ${meter}-cap has ${already} of its ${limit} ${meter} spent in this window, so it refused ${quantity} more.`,
            budget: `${meter}-cap`,
            split: {},
            window: { start: 1_780_000_000_000, end: 1_782_592_000_000 },
            unit: "units",
            limit,
            spent: already,
            requested: quantity,
            frozen: false,
          });
        }
      }
      for (const [meter, quantity] of Object.entries(quantities))
        spent.set(meter, (spent.get(meter) ?? 0) + quantity);
      reservations.set(id, { quantities, labels, settled: null });
      return answer(200, { id, reservedAt: 1 });
    }

    if (path === `${prefix}settlements`) {
      const held = reservations.get(id);
      if (held === undefined)
        return answer(404, { _tag: "ReservationNotFound", message: `No reservation ${id}.`, id });
      const reserved = held.quantities;
      if (Object.keys(reserved).sort().join() !== Object.keys(quantities).sort().join()) {
        return answer(422, { _tag: "MetersMismatch", message: "Other meters.", id });
      }
      if (held.settled !== null) {
        return same(held.settled, quantities)
          ? answer(200, { id, settledAt: 2 })
          : answer(409, { _tag: "AlreadySettled", message: `${id} was settled before.`, id });
      }
      for (const [meter, quantity] of Object.entries(quantities)) {
        spent.set(meter, (spent.get(meter) ?? 0) - (reserved[meter] ?? 0) + quantity);
      }
      held.settled = quantities;
      return answer(200, { id, settledAt: 2 });
    }
    return answer(404, { _tag: "NotFound", message: `No route ${path}.` });
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The mock isn't listening on a port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    received,
    reservations,
    spent,
    faults,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

interface Request {
  readonly id: string;
  readonly quantities: Record<string, number>;
  readonly labels: Record<string, string>;
}

/** The request, if it keeps Tidegate's rules, or why it doesn't. */
function parseRequest(body: unknown, isReserve: boolean): Request | string {
  if (!isObject(body)) return "body: expected an object";
  const allowed = isReserve ? ["id", "quantities", "labels"] : ["id", "quantities"];
  for (const field of Object.keys(body))
    if (!allowed.includes(field)) return `body.${field}: unknown field`;
  const id = body.id;
  if (typeof id !== "string" || !KEY.test(id) || id.length > 128)
    return `body.id: ${String(id)} is not an id`;
  if (!isObject(body.quantities)) return "body.quantities: expected an object";
  const quantities: Record<string, number> = {};
  const entries = Object.entries(body.quantities);
  if (entries.length < 1 || entries.length > 16) return "body.quantities: 1 to 16 meters";
  for (const [meter, quantity] of entries) {
    if (!KEY.test(meter) || meter.length > 128)
      return `body.quantities: ${meter} is not a meter id`;
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 0) {
      return `body.quantities.${meter}: not a whole number`;
    }
    quantities[meter] = quantity;
  }
  const labels: Record<string, string> = {};
  if (isReserve) {
    if (!isObject(body.labels)) return "body.labels: expected an object";
    const labelEntries = Object.entries(body.labels);
    if (labelEntries.length > 16) return "body.labels: at most 16 labels";
    for (const [key, value] of labelEntries) {
      if (!KEY.test(key) || key.length > 64) return `body.labels: key ${key} is not a label key`;
      if (
        typeof value !== "string" ||
        Array.from(value).length < 1 ||
        Array.from(value).length > 256
      ) {
        return `body.labels.${key}: use 1 to 256 characters`;
      }
      labels[key] = value;
    }
  }
  return { id, quantities, labels };
}

function same(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const sorted = (record: Readonly<Record<string, unknown>>) =>
    JSON.stringify(Object.entries(record).sort(([x], [y]) => x.localeCompare(y)));
  return sorted(a) === sorted(b);
}
