// src/bin/post.ts
import { setTimeout } from "node:timers/promises";

// src/http.ts
var BACKOFF_MS = [1e3, 2e3, 4e3];
var MAX_WAIT_MS = 1e4;
var TIMEOUT_MS = 1e4;
async function sendJson(call) {
  let last = { _tag: "Unreachable", reason: "no attempt was made" };
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt += 1) {
    if (attempt > 0) {
      const backoff = BACKOFF_MS[attempt - 1] ?? 0;
      const asked = last._tag === "Answered" && last.retryAfter !== null ? last.retryAfter * 1e3 : 0;
      await call.sleep(Math.min(Math.max(backoff, asked), MAX_WAIT_MS));
    }
    last = await sendOnce(call);
    if (last._tag === "Answered" && !call.retryable(last.status, last.body)) return last;
  }
  return last;
}
async function sendOnce(call) {
  let response;
  try {
    response = await fetch(call.url, {
      method: call.method,
      headers: {
        ...call.headers,
        ...call.body === void 0 ? {} : { "Content-Type": "application/json" }
      },
      ...call.body === void 0 ? {} : { body: JSON.stringify(call.body) },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    return { _tag: "Unreachable", reason: describe(error) };
  }
  let text;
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
    retryAfter: Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : null
  };
}
function parseJson(text) {
  if (text === "") return null;
  try {
    const parsed = JSON.parse(text);
    return parsed;
  } catch {
    return null;
  }
}
function describe(error) {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

// src/json.ts
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringField(object, key) {
  const value = object[key];
  return typeof value === "string" ? value : null;
}

// src/meter.ts
function meterOf(sku) {
  return `github.${sku.replaceAll("_", "-")}.minutes`;
}
var FREE_FOR_PUBLIC = new Set(
  [
    "actions_linux",
    "actions_linux_slim",
    "actions_linux_arm",
    "actions_windows",
    "actions_windows_arm",
    "actions_macos"
  ].map(meterOf)
);
function billedMinutes(startedAt, now) {
  return Math.max(1, Math.ceil((now - startedAt) / 6e4));
}

// src/tidegate.ts
async function settle(tidegate, request) {
  const answer = await post(tidegate, "settlements", request);
  if (answer._tag === "Unreachable") return { _tag: "Failed", reason: answer.reason };
  if (answer.status === 200) return { _tag: "Settled" };
  if (answer.status === 409 && tagOf(answer.body) === "AlreadySettled")
    return { _tag: "AlreadySettled" };
  return { _tag: "Failed", reason: describeAnswer(answer) };
}
function post(tidegate, resource, body) {
  return sendJson({
    method: "POST",
    url: `${tidegate.url}/tenants/${encodeURIComponent(tidegate.organization)}/${resource}`,
    headers: { Authorization: `Bearer ${tidegate.key}`, Accept: "application/json" },
    body,
    // Tidegate's own trouble, or the load gate turning the key's call away for now; a denial is
    // a 429 too, but a decision, not trouble.
    retryable: (status, answer) => status >= 500 || status === 429 && tagOf(answer) === "TooManyRequests",
    sleep: tidegate.sleep
  });
}
function tagOf(body) {
  return isObject(body) ? stringField(body, "_tag") : null;
}
function describeAnswer(answer) {
  const tag = tagOf(answer.body);
  const message = isObject(answer.body) ? stringField(answer.body, "message") : null;
  return [`HTTP ${answer.status}`, tag, message].filter((part) => part !== null).join(": ");
}

// src/main.ts
var STATE = {
  reservationId: "reservation-id",
  meter: "meter",
  startedAt: "started-at"
};

// src/post.ts
async function post2({ runner: runner2, sleep, now }) {
  const reservationId = runner2.state(STATE.reservationId);
  if (reservationId === "") return;
  try {
    const meter = runner2.state(STATE.meter);
    const startedAt = Number(runner2.state(STATE.startedAt));
    const minutes = billedMinutes(startedAt, now());
    const result = await settle(
      {
        url: (runner2.input("url") || "https://tidegate.attune.inc").replace(/\/+$/, ""),
        organization: runner2.input("organization"),
        key: runner2.input("key"),
        sleep
      },
      { id: reservationId, quantities: { [meter]: minutes } }
    );
    switch (result._tag) {
      case "Settled":
        runner2.info(`Tidegate settled ${reservationId} at ${minutes} minutes of ${meter}.`);
        return;
      case "AlreadySettled":
        runner2.notice(
          `Tidegate had already settled ${reservationId}, with other minutes; it keeps that settlement.`
        );
        return;
      case "Failed":
        runner2.warning(
          `Couldn't settle ${reservationId} at ${minutes} minutes, so it stays charged at its estimate. ${result.reason}`
        );
        return;
    }
  } catch (error) {
    runner2.warning(
      `Couldn't settle ${reservationId}, so it stays charged at its estimate. ${describe(error)}`
    );
  }
}

// src/runner.ts
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
function actionsRunner(env, write) {
  const annotate = (command, message) => write(`::${command} title=Tidegate::${escapeData(message)}`);
  const fileCommand = (variable, name, value) => {
    const path = env[variable];
    if (!path) {
      throw new Error(`The runner gave no ${variable}; this action needs a current runner.`);
    }
    const delimiter = `ghadelimiter_${randomUUID()}`;
    appendFileSync(path, `${name}<<${delimiter}
${value}
${delimiter}
`);
  };
  return {
    env,
    input: (name) => (env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`] ?? "").trim(),
    state: (name) => env[`STATE_${name}`] ?? "",
    info: write,
    notice: (message) => annotate("notice", message),
    warning: (message) => annotate("warning", message),
    error: (message) => annotate("error", message),
    setOutput: (name, value) => fileCommand("GITHUB_OUTPUT", name, value),
    saveState: (name, value) => fileCommand("GITHUB_STATE", name, value),
    appendSummary: (markdown) => {
      const path = env.GITHUB_STEP_SUMMARY;
      if (path) appendFileSync(path, `${markdown}
`);
    }
  };
}
function escapeData(message) {
  return message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

// src/bin/post.ts
var runner = actionsRunner(process.env, (line) => process.stdout.write(`${line}
`));
try {
  await post2({ runner, sleep: (ms) => setTimeout(ms), now: () => Date.now() });
} catch (error) {
  runner.warning(
    `The action's post step failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`
  );
}
process.exitCode = 0;
