import { readFileSync } from "node:fs";
import { type Answer, sendJson } from "./http.ts";
import { booleanField, isObject, numberField, stringArrayField, stringField } from "./json.ts";
import type { Env } from "./runner.ts";

/** The job this step runs in, as GitHub's jobs API describes it. */
export interface Job {
  /** The job's numeric id, unique across GitHub; a re-run's jobs get new ones. */
  readonly id: number;
  /** Its display name, with any matrix values, such as `test (ubuntu-latest, 22)`. */
  readonly name: string;
  /** When it started, in epoch milliseconds: GitHub bills from here. */
  readonly startedAt: number;
  /** Its `runs-on` labels. */
  readonly labels: readonly string[];
  readonly runnerGroup: string | null;
}

export type JobLookup =
  | { readonly _tag: "Found"; readonly job: Job }
  /** GitHub refused: the token can't read the run's jobs. */
  | { readonly _tag: "Refused"; readonly reason: string }
  /** GitHub couldn't be reached, or didn't list the job. */
  | { readonly _tag: "Unavailable"; readonly reason: string };

export interface GitHub {
  readonly env: Env;
  readonly token: string;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

/** How long to wait before each look for the job on this runner, about half a minute in all. */
const LOOKS = [0, 2_000, 3_000, 5_000, 8_000, 12_000];

/**
 * Finds the job this step runs in: by its id when `job.check_run_id` gave one, else as the job
 * of this run attempt that is in progress on this runner, since a runner runs one job at a time.
 */
export async function findJob(github: GitHub, jobId: number | null): Promise<JobLookup> {
  const repository = github.env.GITHUB_REPOSITORY ?? "";
  if (jobId !== null) {
    const answer = await get(github, `/repos/${repository}/actions/jobs/${jobId}`);
    if (answer._tag === "Unreachable") return { _tag: "Unavailable", reason: answer.reason };
    if (answer.status !== 200) return refusedOrUnavailable(answer);
    const job = readJob(answer.body);
    return job === null
      ? {
          _tag: "Unavailable",
          reason: `GitHub's answer for job ${jobId} isn't one this action reads.`,
        }
      : { _tag: "Found", job };
  }

  const runnerName = github.env.RUNNER_NAME ?? "";
  const runId = github.env.GITHUB_RUN_ID ?? "";
  const attempt = github.env.GITHUB_RUN_ATTEMPT ?? "1";
  // The job is listed as in progress on its runner by the time its first step runs, though
  // GitHub's API can take tens of seconds to say so; looking again, longer each time, covers it
  // catching up.
  for (const wait of LOOKS) {
    if (wait > 0) await github.sleep(wait);
    for (let page = 1; ; page += 1) {
      const answer = await get(
        github,
        `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      );
      if (answer._tag === "Unreachable") return { _tag: "Unavailable", reason: answer.reason };
      if (answer.status !== 200) return refusedOrUnavailable(answer);
      const jobs = isObject(answer.body) ? answer.body.jobs : null;
      if (!Array.isArray(jobs)) {
        return {
          _tag: "Unavailable",
          reason: "GitHub's list of the run's jobs isn't one this action reads.",
        };
      }
      for (const raw of jobs) {
        if (!isObject(raw)) continue;
        if (
          stringField(raw, "runner_name") !== runnerName ||
          stringField(raw, "status") !== "in_progress"
        )
          continue;
        const job = readJob(raw);
        if (job !== null) return { _tag: "Found", job };
      }
      if (jobs.length < 100) break;
    }
  }
  return {
    _tag: "Unavailable",
    reason: `GitHub listed no job of run ${runId} attempt ${attempt} in progress on runner "${runnerName}".`,
  };
}

/**
 * Whether the repository is public, from the event that started the run, or else from the API.
 * Null when neither says.
 */
export async function isPublic(github: GitHub): Promise<boolean | null> {
  const eventPath = github.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    try {
      const event: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
      const repository = isObject(event) ? event.repository : null;
      const isPrivate = isObject(repository) ? booleanField(repository, "private") : null;
      if (isPrivate !== null) return !isPrivate;
    } catch {
      // Fall through to the API.
    }
  }
  const answer = await get(github, `/repos/${github.env.GITHUB_REPOSITORY ?? ""}`);
  if (answer._tag !== "Answered" || answer.status !== 200 || !isObject(answer.body)) return null;
  const isPrivate = booleanField(answer.body, "private");
  return isPrivate === null ? null : !isPrivate;
}

function get(github: GitHub, path: string): Promise<Answer> {
  return sendJson({
    method: "GET",
    url: `${github.env.GITHUB_API_URL || "https://api.github.com"}${path}`,
    headers: {
      Authorization: `Bearer ${github.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "tidegate-action",
    },
    retryable: (status) => status >= 500 || status === 429,
    sleep: github.sleep,
  });
}

function refusedOrUnavailable(answer: Extract<Answer, { _tag: "Answered" }>): JobLookup {
  const message = isObject(answer.body) ? stringField(answer.body, "message") : null;
  const said = `GitHub answered HTTP ${answer.status}${message === null ? "" : `: ${message}`}`;
  if (answer.status === 401 || answer.status === 403 || answer.status === 404) {
    return {
      _tag: "Refused",
      reason: `${said}. The action reads the job from GitHub's API: give the job \`permissions: actions: read\`, or pass a \`github-token\` that can read Actions.`,
    };
  }
  return { _tag: "Unavailable", reason: said };
}

function readJob(raw: unknown): Job | null {
  if (!isObject(raw)) return null;
  const id = numberField(raw, "id");
  const name = stringField(raw, "name");
  const startedAt = Date.parse(stringField(raw, "started_at") ?? "");
  const labels = stringArrayField(raw, "labels");
  if (id === null || name === null || Number.isNaN(startedAt) || labels === null) return null;
  return { id, name, startedAt, labels, runnerGroup: stringField(raw, "runner_group_name") };
}
