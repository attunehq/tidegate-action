import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/main.ts";
import { post } from "../src/post.ts";
import { actionsRunner, type Exit } from "../src/runner.ts";
import { type JobFixture, type MockGitHub, startMockGitHub } from "./mock-github.ts";
import { type Fault, type MockTidegate, startMockTidegate } from "./mock-tidegate.ts";

// Runs the action's main and post steps as the runner would: inputs and facts in the
// environment, outputs and state through the runner's command files, the log through a line
// writer. Tidegate and GitHub are local mock servers.

export const STARTED_AT = Date.parse("2026-12-04T10:00:00Z");

export const THIS_JOB: JobFixture = {
  id: 4242,
  name: "test (ubuntu-latest, 24)",
  status: "in_progress",
  started_at: "2026-12-04T10:00:00Z",
  labels: ["ubuntu-latest"],
  runner_name: "GitHub Actions 7",
  runner_group_name: "GitHub Actions",
};

export interface Setup {
  readonly jobs?: readonly JobFixture[];
  readonly private?: boolean;
  readonly limits?: Readonly<Record<string, number>>;
  readonly faults?: Fault[];
  /** Overrides of the step's environment and inputs (`INPUT_...`); undefined removes one. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface StepResult {
  readonly lines: string[];
  readonly outputs: Record<string, string>;
  readonly state: Record<string, string>;
  readonly summary: string;
}

export interface Fixture {
  readonly tidegate: MockTidegate;
  readonly github: MockGitHub;
  /** Every wait the action asked for, in milliseconds. */
  readonly sleeps: number[];
  main(): Promise<StepResult & { readonly exit: Exit }>;
  /** Runs post, at `now`, with the state main saved. */
  post(state: Record<string, string>, now: number): Promise<StepResult>;
  close(): Promise<void>;
}

export async function setup(options: Setup = {}): Promise<Fixture> {
  const tidegate = await startMockTidegate({
    organization: "org_acme",
    key: "tg_secret",
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.faults ? { faults: options.faults } : {}),
  });
  const github = await startMockGitHub({
    repository: "acme/widgets",
    runId: 900,
    attempt: 2,
    token: "gh_token",
    jobs: options.jobs ?? [THIS_JOB],
    private: options.private ?? true,
  });
  const dir = mkdtempSync(join(tmpdir(), "tidegate-action-"));
  const eventPath = join(dir, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({ repository: { full_name: "acme/widgets", private: options.private ?? true } }),
  );
  const sleeps: number[] = [];
  const sleep = (milliseconds: number) => {
    sleeps.push(milliseconds);
    return Promise.resolve();
  };

  const baseEnv: Record<string, string | undefined> = {
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_WORKFLOW_REF: "acme/widgets/.github/workflows/ci.yml@refs/pull/12/merge",
    GITHUB_ACTOR: "ada",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_HEAD_REF: "ada/faster-tests",
    GITHUB_REF_NAME: "12/merge",
    GITHUB_RUN_ID: "900",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_API_URL: github.url,
    GITHUB_EVENT_PATH: eventPath,
    RUNNER_NAME: "GitHub Actions 7",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_ENVIRONMENT: "github-hosted",
    INPUT_ORGANIZATION: "org_acme",
    INPUT_KEY: "tg_secret",
    INPUT_URL: tidegate.url,
    INPUT_MINUTES: "30",
    "INPUT_IF-UNAVAILABLE": "deny",
    INPUT_METER: "",
    INPUT_LABELS: "",
    "INPUT_COUNT-FREE-MINUTES": "false",
    "INPUT_GITHUB-TOKEN": "gh_token",
    "INPUT_JOB-ID": "4242",
    ...options.env,
  };

  let step = 0;
  const run = async <T>(
    extra: Record<string, string>,
    body: (runner: ReturnType<typeof actionsRunner>) => Promise<T>,
  ) => {
    step += 1;
    const files = {
      GITHUB_OUTPUT: join(dir, `output-${step}`),
      GITHUB_STATE: join(dir, `state-${step}`),
      GITHUB_STEP_SUMMARY: join(dir, `summary-${step}`),
    };
    for (const path of Object.values(files)) writeFileSync(path, "");
    const lines: string[] = [];
    const runner = actionsRunner({ ...baseEnv, ...files, ...extra }, (line) => lines.push(line));
    const value = await body(runner);
    return {
      value,
      lines,
      outputs: readCommands(files.GITHUB_OUTPUT),
      state: readCommands(files.GITHUB_STATE),
      summary: readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
    };
  };

  return {
    tidegate,
    github,
    sleeps,
    main: async () => {
      const { value, ...rest } = await run({}, (runner) => main({ runner, sleep }));
      return { exit: value, ...rest };
    },
    post: async (state, now) => {
      // The runner gives post the state main saved as `STATE_<name>`.
      const stateEnv = Object.fromEntries(
        Object.entries(state).map(([name, value]) => [`STATE_${name}`, value]),
      );
      const { value: _, ...rest } = await run(stateEnv, (runner) =>
        post({ runner, sleep, now: () => now }),
      );
      return rest;
    },
    close: async () => {
      await Promise.all([tidegate.close(), github.close()]);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The values a step wrote to a command file, in GitHub's `name<<delimiter` form. */
function readCommands(path: string): Record<string, string> {
  const lines = readFileSync(path, "utf8").split("\n");
  const values: Record<string, string> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const start = /^(.+?)<<(.+)$/.exec(lines[index] ?? "");
    if (!start) continue;
    const [, name = "", delimiter = ""] = start;
    const value: string[] = [];
    for (index += 1; index < lines.length && lines[index] !== delimiter; index += 1)
      value.push(lines[index] ?? "");
    values[name] = value.join("\n");
  }
  return values;
}
