import type { Runner } from "./runner.ts";

/** What to do when Tidegate gives no answer: continue unmetered, or fail the job. */
export type IfUnavailable = "allow" | "deny";

/** The action's inputs, checked. */
export interface Inputs {
  /** The Tidegate organization id, `org_...`. */
  readonly organization: string;
  /** The spender key, or null when none was given, as in a pull request from a fork. */
  readonly key: string | null;
  /** Tidegate's address, without a trailing slash. */
  readonly url: string;
  /** The job's estimated minutes, which the reservation holds. */
  readonly minutes: number;
  readonly ifUnavailable: IfUnavailable;
  /** The meter to charge, or null to choose it from the runner. */
  readonly meter: string | null;
  /** The labels the user adds, beside the action's own. */
  readonly labels: ReadonlyMap<string, string>;
  readonly countFreeMinutes: boolean;
  readonly githubToken: string;
  /** The job's numeric id, from `job.check_run_id`, or null to look it up by runner name. */
  readonly jobId: number | null;
}

export type Parsed =
  | { readonly ok: true; readonly inputs: Inputs }
  | { readonly ok: false; readonly errors: readonly string[] };

/** The labels the action adds itself; the user's may not reuse their keys. */
export const OWN_LABEL_PREFIX = "github.";
/** How many labels the action adds itself, so how many of the 16 are left for the user's. */
export const OWN_LABEL_COUNT = 6;
/** The most labels one reservation carries. */
export const MAX_LABELS = 16;

// Tidegate's rules for ids and label keys: letters, digits, `.`, `_`, `:`, `-`.
const KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;
const ORGANIZATION_PATTERN = /^org_[A-Za-z0-9]+$/;

/** Whether `value` is a Tidegate key (an id or a label key) of at most `max` characters. */
export function isKey(value: string, max: number): boolean {
  return KEY_PATTERN.test(value) && value.length <= max;
}

/**
 * A string's length in characters, as Tidegate counts it: code points, not UTF-16 units or
 * grapheme clusters.
 */
export function characters(value: string): number {
  return Array.from(value).length;
}

/** Reads and checks every input, reporting every problem at once. */
export function parseInputs(runner: Pick<Runner, "input">): Parsed {
  const errors: string[] = [];

  const organization = runner.input("organization");
  if (!ORGANIZATION_PATTERN.test(organization) || organization.length > 64) {
    errors.push(
      organization === ""
        ? "Set `organization` to your Tidegate organization's id, `org_...`; the Keys page in Tidegate's Settings shows it."
        : `\`organization\` is "${organization}", which isn't a Tidegate organization id: it starts with \`org_\`, then letters and digits.`,
    );
  }

  const rawUrl = runner.input("url") || "https://tidegate.attune.inc";
  let url = rawUrl.replace(/\/+$/, "");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("not http");
  } catch {
    errors.push(`\`url\` is "${rawUrl}", which isn't an http or https address.`);
    url = "";
  }

  const rawMinutes = runner.input("minutes");
  const minutes = /^[0-9]+$/.test(rawMinutes) ? Number.parseInt(rawMinutes, 10) : Number.NaN;
  if (!(minutes >= 1 && Number.isSafeInteger(minutes))) {
    errors.push(
      rawMinutes === ""
        ? "Set `minutes` to the job's estimate in whole minutes, and the job's `timeout-minutes` to the same."
        : `\`minutes\` is "${rawMinutes}"; it must be a whole number of minutes, at least 1.`,
    );
  }

  const rawIfUnavailable = runner.input("if-unavailable");
  let ifUnavailable: IfUnavailable = "deny";
  if (rawIfUnavailable === "allow" || rawIfUnavailable === "deny") {
    ifUnavailable = rawIfUnavailable;
  } else {
    errors.push(
      rawIfUnavailable === ""
        ? "Set `if-unavailable` to `allow` (continue unmetered) or `deny` (fail the job), for when Tidegate can't be reached or no key is given."
        : `\`if-unavailable\` is "${rawIfUnavailable}"; it must be \`allow\` or \`deny\`.`,
    );
  }

  const rawMeter = runner.input("meter");
  if (rawMeter !== "" && !isKey(rawMeter, 128)) {
    errors.push(
      `\`meter\` is "${rawMeter}", which isn't a meter id: up to 128 letters, digits, \`.\`, \`_\`, \`:\`, or \`-\`.`,
    );
  }

  const labels = parseLabels(runner.input("labels"), errors);

  const rawCountFree = runner.input("count-free-minutes");
  let countFreeMinutes = false;
  if (rawCountFree === "true") countFreeMinutes = true;
  else if (rawCountFree !== "false" && rawCountFree !== "") {
    errors.push(`\`count-free-minutes\` is "${rawCountFree}"; it must be \`true\` or \`false\`.`);
  }

  const githubToken = runner.input("github-token");
  if (githubToken === "") {
    errors.push(
      "`github-token` is empty; leave it unset to use the job's own token, with `permissions: actions: read`.",
    );
  }

  const rawJobId = runner.input("job-id");
  let jobId: number | null = null;
  if (rawJobId !== "") {
    jobId = /^[0-9]+$/.test(rawJobId) ? Number.parseInt(rawJobId, 10) : null;
    if (jobId === null || !Number.isSafeInteger(jobId)) {
      errors.push(`\`job-id\` is "${rawJobId}", which isn't a job id. Leave it unset.`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  const key = runner.input("key");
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
      jobId,
    },
  };
}

/** The `labels` input: one `key=value` per line; blank lines and `#` comments are skipped. */
function parseLabels(text: string, errors: string[]): Map<string, string> {
  // A map, not an object: `__proto__` is a valid label key.
  const labels = new Map<string, string>();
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
        `The label key "${key}" isn't one Tidegate takes: up to 64 letters, digits, \`.\`, \`_\`, \`:\`, or \`-\`.`,
      );
    } else if (key.startsWith(OWN_LABEL_PREFIX)) {
      errors.push(
        `The label key "${key}" starts with \`${OWN_LABEL_PREFIX}\`, which the action keeps for its own labels.`,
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
      `\`labels\` gives ${count} labels, but a reservation carries at most ${MAX_LABELS} and the action adds ${OWN_LABEL_COUNT} of its own, so give at most ${MAX_LABELS - OWN_LABEL_COUNT}.`,
    );
  }
  return labels;
}
