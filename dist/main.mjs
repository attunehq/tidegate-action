// src/bin/main.ts
import { setTimeout } from "node:timers/promises";

// src/github.ts
import { readFileSync } from "node:fs";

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
function numberField(object, key) {
  const value = object[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function booleanField(object, key) {
  const value = object[key];
  return typeof value === "boolean" ? value : null;
}
function stringArrayField(object, key) {
  const value = object[key];
  if (!Array.isArray(value)) return null;
  const strings = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    strings.push(item);
  }
  return strings;
}
function stringRecordField(object, key) {
  const value = object[key];
  if (!isObject(value)) return null;
  const record = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return null;
    record[k] = v;
  }
  return record;
}

// src/github.ts
var LOOKS = [0, 2e3, 3e3, 5e3, 8e3, 12e3];
async function findJob(github, jobId) {
  const repository = github.env.GITHUB_REPOSITORY ?? "";
  if (jobId !== null) {
    const answer = await get(github, `/repos/${repository}/actions/jobs/${jobId}`);
    if (answer._tag === "Unreachable") return { _tag: "Unavailable", reason: answer.reason };
    if (answer.status !== 200) return refusedOrUnavailable(answer);
    const job = readJob(answer.body);
    return job === null ? {
      _tag: "Unavailable",
      reason: `GitHub's answer for job ${jobId} isn't one this action reads.`
    } : { _tag: "Found", job };
  }
  const runnerName = github.env.RUNNER_NAME ?? "";
  const runId = github.env.GITHUB_RUN_ID ?? "";
  const attempt = github.env.GITHUB_RUN_ATTEMPT ?? "1";
  for (const wait of LOOKS) {
    if (wait > 0) await github.sleep(wait);
    for (let page = 1; ; page += 1) {
      const answer = await get(
        github,
        `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`
      );
      if (answer._tag === "Unreachable") return { _tag: "Unavailable", reason: answer.reason };
      if (answer.status !== 200) return refusedOrUnavailable(answer);
      const jobs = isObject(answer.body) ? answer.body.jobs : null;
      if (!Array.isArray(jobs)) {
        return {
          _tag: "Unavailable",
          reason: "GitHub's list of the run's jobs isn't one this action reads."
        };
      }
      for (const raw of jobs) {
        if (!isObject(raw)) continue;
        if (stringField(raw, "runner_name") !== runnerName || stringField(raw, "status") !== "in_progress")
          continue;
        const job = readJob(raw);
        if (job !== null) return { _tag: "Found", job };
      }
      if (jobs.length < 100) break;
    }
  }
  return {
    _tag: "Unavailable",
    reason: `GitHub listed no job of run ${runId} attempt ${attempt} in progress on runner "${runnerName}".`
  };
}
async function isPublic(github) {
  const eventPath = github.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    try {
      const event = JSON.parse(readFileSync(eventPath, "utf8"));
      const repository = isObject(event) ? event.repository : null;
      const isPrivate2 = isObject(repository) ? booleanField(repository, "private") : null;
      if (isPrivate2 !== null) return !isPrivate2;
    } catch {
    }
  }
  const answer = await get(github, `/repos/${github.env.GITHUB_REPOSITORY ?? ""}`);
  if (answer._tag !== "Answered" || answer.status !== 200 || !isObject(answer.body)) return null;
  const isPrivate = booleanField(answer.body, "private");
  return isPrivate === null ? null : !isPrivate;
}
function get(github, path) {
  return sendJson({
    method: "GET",
    url: `${github.env.GITHUB_API_URL || "https://api.github.com"}${path}`,
    headers: {
      Authorization: `Bearer ${github.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "tidegate-action"
    },
    retryable: (status) => status >= 500 || status === 429,
    sleep: github.sleep
  });
}
function refusedOrUnavailable(answer) {
  const message = isObject(answer.body) ? stringField(answer.body, "message") : null;
  const said = `GitHub answered HTTP ${answer.status}${message === null ? "" : `: ${message}`}`;
  if (answer.status === 401 || answer.status === 403 || answer.status === 404) {
    return {
      _tag: "Refused",
      reason: `${said}. The action reads the job from GitHub's API: give the job \`permissions: actions: read\`, or pass a \`github-token\` that can read Actions.`
    };
  }
  return { _tag: "Unavailable", reason: said };
}
function readJob(raw) {
  if (!isObject(raw)) return null;
  const id = numberField(raw, "id");
  const name = stringField(raw, "name");
  const startedAt = Date.parse(stringField(raw, "started_at") ?? "");
  const labels = stringArrayField(raw, "labels");
  if (id === null || name === null || Number.isNaN(startedAt) || labels === null) return null;
  return { id, name, startedAt, labels, runnerGroup: stringField(raw, "runner_group_name") };
}

// src/inputs.ts
var OWN_LABEL_PREFIX = "github.";
var OWN_LABEL_COUNT = 6;
var MAX_LABELS = 16;
var KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;
var ORGANIZATION_PATTERN = /^org_[A-Za-z0-9]+$/;
function isKey(value, max) {
  return KEY_PATTERN.test(value) && value.length <= max;
}
function characters(value) {
  return Array.from(value).length;
}
function parseInputs(runner2) {
  const errors = [];
  const organization = runner2.input("organization");
  if (!ORGANIZATION_PATTERN.test(organization) || organization.length > 64) {
    errors.push(
      organization === "" ? "Set `organization` to your Tidegate organization's id, `org_...`; the Keys page in Tidegate's Settings shows it." : `\`organization\` is "${organization}", which isn't a Tidegate organization id: it starts with \`org_\`, then letters and digits.`
    );
  }
  const rawUrl = runner2.input("url") || "https://tidegate.attune.inc";
  let url = rawUrl.replace(/\/+$/, "");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("not http");
  } catch {
    errors.push(`\`url\` is "${rawUrl}", which isn't an http or https address.`);
    url = "";
  }
  const rawMinutes = runner2.input("minutes");
  const minutes = /^[0-9]+$/.test(rawMinutes) ? Number.parseInt(rawMinutes, 10) : Number.NaN;
  if (!(minutes >= 1 && Number.isSafeInteger(minutes))) {
    errors.push(
      rawMinutes === "" ? "Set `minutes` to the job's estimate in whole minutes, and the job's `timeout-minutes` to the same." : `\`minutes\` is "${rawMinutes}"; it must be a whole number of minutes, at least 1.`
    );
  }
  const rawIfUnavailable = runner2.input("if-unavailable");
  let ifUnavailable = "deny";
  if (rawIfUnavailable === "allow" || rawIfUnavailable === "deny") {
    ifUnavailable = rawIfUnavailable;
  } else {
    errors.push(
      rawIfUnavailable === "" ? "Set `if-unavailable` to `allow` (continue unmetered) or `deny` (fail the job), for when Tidegate can't be reached or no key is given." : `\`if-unavailable\` is "${rawIfUnavailable}"; it must be \`allow\` or \`deny\`.`
    );
  }
  const rawMeter = runner2.input("meter");
  if (rawMeter !== "" && !isKey(rawMeter, 128)) {
    errors.push(
      `\`meter\` is "${rawMeter}", which isn't a meter id: up to 128 letters, digits, \`.\`, \`_\`, \`:\`, or \`-\`.`
    );
  }
  const labels = parseLabels(runner2.input("labels"), errors);
  const rawCountFree = runner2.input("count-free-minutes");
  let countFreeMinutes = false;
  if (rawCountFree === "true") countFreeMinutes = true;
  else if (rawCountFree !== "false" && rawCountFree !== "") {
    errors.push(`\`count-free-minutes\` is "${rawCountFree}"; it must be \`true\` or \`false\`.`);
  }
  const githubToken = runner2.input("github-token");
  if (githubToken === "") {
    errors.push(
      "`github-token` is empty; leave it unset to use the job's own token, with `permissions: actions: read`."
    );
  }
  const rawJobId = runner2.input("job-id");
  let jobId = null;
  if (rawJobId !== "") {
    jobId = /^[0-9]+$/.test(rawJobId) ? Number.parseInt(rawJobId, 10) : null;
    if (jobId === null || !Number.isSafeInteger(jobId)) {
      errors.push(`\`job-id\` is "${rawJobId}", which isn't a job id. Leave it unset.`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  const key = runner2.input("key");
  return {
    ok: true,
    inputs: {
      organization,
      key: key === "" ? null : key,
      url,
      minutes,
      ifUnavailable,
      meter: rawMeter === "" ? null : rawMeter,
      labels,
      countFreeMinutes,
      githubToken,
      jobId
    }
  };
}
function parseLabels(text, errors) {
  const labels = /* @__PURE__ */ new Map();
  let count = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals < 0) {
      errors.push(`The label "${line}" has no \`=\`; write each label as \`key=value\`.`);
      continue;
    }
    const key = line.slice(0, equals).trim();
    const value = line.slice(equals + 1).trim();
    if (!isKey(key, 64)) {
      errors.push(
        `The label key "${key}" isn't one Tidegate takes: up to 64 letters, digits, \`.\`, \`_\`, \`:\`, or \`-\`.`
      );
    } else if (key.startsWith(OWN_LABEL_PREFIX)) {
      errors.push(
        `The label key "${key}" starts with \`${OWN_LABEL_PREFIX}\`, which the action keeps for its own labels.`
      );
    } else if (labels.has(key)) {
      errors.push(`The label key "${key}" is given twice.`);
    }
    const length = characters(value);
    if (length < 1 || length > 256) {
      errors.push(`The label "${key}" has a value of ${length} characters; a value has 1 to 256.`);
    }
    labels.set(key, value);
    count += 1;
  }
  if (count > MAX_LABELS - OWN_LABEL_COUNT) {
    errors.push(
      `\`labels\` gives ${count} labels, but a reservation carries at most ${MAX_LABELS} and the action adds ${OWN_LABEL_COUNT} of its own, so give at most ${MAX_LABELS - OWN_LABEL_COUNT}.`
    );
  }
  return labels;
}

// src/labels.ts
function githubLabels(env, jobName) {
  const repository = env.GITHUB_REPOSITORY ?? "";
  const labels = /* @__PURE__ */ new Map();
  const add = (key, value) => {
    if (value !== "") labels.set(key, Array.from(value).slice(0, 256).join(""));
  };
  add("github.repository", repository);
  add("github.workflow", workflowPath(env.GITHUB_WORKFLOW_REF ?? "", repository));
  add("github.job", jobName);
  add("github.actor", env.GITHUB_ACTOR ?? "");
  add("github.event", env.GITHUB_EVENT_NAME ?? "");
  add("github.branch", env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || "");
  return labels;
}
function workflowPath(workflowRef, repository) {
  const path = /^(.*?\.ya?ml)@/.exec(workflowRef)?.[1] ?? workflowRef.split("@")[0] ?? "";
  const prefix = `${repository}/`;
  return repository !== "" && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

// src/meter.ts
var STANDARD_GROUP = "GitHub Actions";
var STANDARD_LABEL = /^(ubuntu-(latest|slim|\d{2}\.\d{2})(-arm)?|windows-(latest|\d{2,4})(-arm)?|macos-(latest|\d{2})(-intel|-large|-xlarge)?)$/;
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
function chooseMeter(facts) {
  const unknown = (what) => ({
    _tag: "Unknown",
    reason: `${what}, so the action can't tell which of GitHub's runner SKUs bills it. Set \`meter\` to its Tidegate meter, such as \`github.linux-4-core.minutes\` for a 4-core Linux larger runner.`
  });
  const unreported = facts.group === null || facts.group === "";
  const standardLabels = facts.labels.length > 0 && facts.labels.every((label) => STANDARD_LABEL.test(label));
  if (unreported ? !standardLabels : facts.group !== STANDARD_GROUP) {
    return unknown(
      `This job runs in the runner group "${facts.group ?? "none"}", not GitHub's standard "${STANDARD_GROUP}" group: it's likely a larger runner`
    );
  }
  const sku = standardSku(facts);
  if (sku === null) {
    return unknown(
      `This job runs on ${facts.os} ${facts.arch} with labels ${facts.labels.join(", ")}`
    );
  }
  return { _tag: "Meter", meter: meterOf(sku) };
}
function standardSku({ os, arch, labels }) {
  switch (os) {
    case "Linux":
      if (labels.includes("ubuntu-slim")) return "actions_linux_slim";
      if (arch === "X64") return "actions_linux";
      if (arch === "ARM64") return "actions_linux_arm";
      return null;
    case "Windows":
      if (arch === "X64") return "actions_windows";
      if (arch === "ARM64") return "actions_windows_arm";
      return null;
    case "macOS":
      if (labels.some((label) => label.includes("xlarge"))) return "macos_xl";
      if (labels.some((label) => label.endsWith("-large"))) return "macos_l";
      return "actions_macos";
    default:
      return null;
  }
}

// src/tidegate.ts
async function reserve(tidegate, request) {
  const answer = await post(tidegate, "reservations", request);
  if (answer._tag === "Unreachable") return { _tag: "Unavailable", reason: answer.reason };
  if (answer.status === 200) return { _tag: "Granted" };
  if (answer.status === 429 && tagOf(answer.body) === "Denied") {
    const denial = readDenial(answer.body);
    if (denial !== null) return { _tag: "Denied", denial };
  }
  if (answer.status === 409 && tagOf(answer.body) === "ReservationConflict")
    return { _tag: "Conflict" };
  if (answer.status >= 400 && answer.status < 500 && answer.status !== 429)
    return { _tag: "Refused", reason: describeAnswer(answer) };
  return { _tag: "Unavailable", reason: describeAnswer(answer) };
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
function readDenial(body) {
  if (!isObject(body)) return null;
  const budget = stringField(body, "budget");
  const unit = stringField(body, "unit");
  const limit = numberField(body, "limit");
  const spent = numberField(body, "spent");
  const requested = numberField(body, "requested");
  const window = body.window;
  const windowEnd = isObject(window) ? numberField(window, "end") : null;
  if (budget === null || unit !== "units" && unit !== "microdollars" || limit === null || spent === null || requested === null || windowEnd === null) {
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
    frozen: booleanField(body, "frozen") ?? false
  };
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
async function main({ runner: runner2, sleep }) {
  const parsed = parseInputs(runner2);
  if (!parsed.ok) {
    for (const error of parsed.errors) runner2.error(error);
    return "failure";
  }
  const inputs = parsed.inputs;
  const outputs = (reserved, reservationId2, meter2) => {
    runner2.setOutput("reserved", String(reserved));
    runner2.setOutput("reservation-id", reservationId2);
    runner2.setOutput("meter", meter2);
  };
  const unmetered = (meter2) => {
    outputs(false, "", meter2);
    return "success";
  };
  const noDecision = (reason, meter2) => {
    outputs(false, "", meter2);
    switch (inputs.ifUnavailable) {
      case "allow":
        runner2.warning(
          `${reason} This job continues unmetered, as \`if-unavailable: allow\` says.`
        );
        return "success";
      case "deny":
        runner2.error(`${reason} This job fails, as \`if-unavailable: deny\` says.`);
        return "failure";
    }
  };
  if (inputs.meter === null && runner2.env.RUNNER_ENVIRONMENT === "self-hosted") {
    runner2.notice(
      "This job runs on a self-hosted runner, whose minutes GitHub doesn't bill, so it isn't metered. Set `meter` to meter it anyway."
    );
    return unmetered("");
  }
  const github = { env: runner2.env, token: inputs.githubToken, sleep };
  const lookup = await findJob(github, inputs.jobId);
  switch (lookup._tag) {
    case "Refused":
      runner2.error(`Couldn't read this job from GitHub. ${lookup.reason}`);
      return "failure";
    case "Unavailable":
      return noDecision(`Couldn't read this job from GitHub. ${lookup.reason}`, inputs.meter ?? "");
    case "Found":
      break;
  }
  const job = lookup.job;
  runner2.info(
    `This is job ${job.id}, "${job.name}", found ${inputs.jobId === null ? "by its runner" : "by its id"}, on runner group "${job.runnerGroup ?? "none"}" with labels ${job.labels.join(", ")}.`
  );
  let meter = inputs.meter;
  if (meter === null) {
    const choice = chooseMeter({
      os: runner2.env.RUNNER_OS ?? "",
      arch: runner2.env.RUNNER_ARCH ?? "",
      group: job.runnerGroup,
      labels: job.labels
    });
    if (choice._tag === "Unknown") {
      runner2.error(choice.reason);
      return "failure";
    }
    meter = choice.meter;
  }
  if (FREE_FOR_PUBLIC.has(meter) && !inputs.countFreeMinutes && await isPublic(github) === true) {
    runner2.notice(
      `This repository is public, and GitHub doesn't bill public repositories for ${meter}, so this job isn't metered. Set \`count-free-minutes: true\` to meter it anyway.`
    );
    return unmetered(meter);
  }
  if (inputs.key === null) {
    return noDecision(
      "No Tidegate `key` was given. GitHub gives no secrets to workflows that pull requests from forks start, among others.",
      meter
    );
  }
  const reservationId = `github-actions:${job.id}`;
  const result = await reserve(
    { url: inputs.url, organization: inputs.organization, key: inputs.key, sleep },
    {
      id: reservationId,
      quantities: { [meter]: inputs.minutes },
      // `Object.fromEntries` defines own properties, so a key such as `__proto__` stays a label.
      labels: Object.fromEntries([...githubLabels(runner2.env, job.name), ...inputs.labels])
    }
  );
  switch (result._tag) {
    case "Granted":
      runner2.saveState(STATE.reservationId, reservationId);
      runner2.saveState(STATE.meter, meter);
      runner2.saveState(STATE.startedAt, String(job.startedAt));
      outputs(true, reservationId, meter);
      runner2.info(
        `Tidegate reserved ${inputs.minutes} minutes of ${meter} for this job, as ${reservationId}.`
      );
      return "success";
    case "Denied":
      runner2.error(`Tidegate denied this job: ${result.denial.message}`);
      runner2.appendSummary(denialSummary(result.denial, meter, inputs.minutes));
      outputs(false, reservationId, meter);
      return "failure";
    case "Conflict":
      runner2.notice(
        `Tidegate already holds ${reservationId} with other quantities or labels, so this job is already counted; the action leaves it as it is.`
      );
      outputs(false, reservationId, meter);
      return "success";
    case "Refused":
      runner2.error(
        `Tidegate refused this job's reservation: ${result.reason}. Check the action's \`key\`, \`organization\` and \`meter\`; this fails the job whatever \`if-unavailable\` says, since it isn't Tidegate being unavailable.`
      );
      outputs(false, "", meter);
      return "failure";
    case "Unavailable":
      return noDecision(`Tidegate gave no decision on this job. ${result.reason}`, meter);
  }
}
function denialSummary(denial, meter, minutes) {
  const amount = (value) => denial.unit === "microdollars" ? new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6
  }).format(value / 1e6) : `${new Intl.NumberFormat("en-US").format(value)} minutes`;
  const split = Object.entries(denial.split).map(
    ([key, value]) => `\`${`${key}=${value}`.replaceAll("`", "'").replaceAll("|", "\\|")}\``
  );
  const rows = [
    ["Budget", `\`${denial.budget}\``],
    ...split.length > 0 ? [["For", split.join(", ")]] : [],
    ["Limit", amount(denial.limit)],
    ["Spent this window", amount(denial.spent)],
    [
      "This job asked for",
      denial.unit === "microdollars" ? `${amount(denial.requested)}: ${minutes} minutes of \`${meter}\`` : `${minutes} minutes of \`${meter}\``
    ],
    ["Resets", `${new Date(denial.windowEnd).toISOString().replace("T", " ").slice(0, 16)} UTC`],
    ...denial.frozen ? [["Frozen", "yes: it refuses everything it counts until an admin unfreezes it"]] : []
  ];
  return [
    "### Tidegate denied this job",
    "",
    escapeMarkdown(denial.message),
    "",
    "| | |",
    "| --- | --- |",
    ...rows.map(([name, value]) => `| ${name} | ${value} |`),
    "",
    "Jobs that need this one won't run. Raise the budget's limit in Tidegate, or wait for it to reset, then re-run the workflow.",
    ""
  ].join("\n");
}
function escapeMarkdown(text) {
  return text.replace(/[\\`*_<>|]/g, (character) => `\\${character}`);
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

// src/bin/main.ts
var runner = actionsRunner(process.env, (line) => process.stdout.write(`${line}
`));
try {
  process.exitCode = await main({ runner, sleep: (ms) => setTimeout(ms) }) === "success" ? 0 : 1;
} catch (error) {
  runner.error(
    `The action failed unexpectedly: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
  );
  process.exitCode = 1;
}
