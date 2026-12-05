import { findJob, isPublic } from "./github.ts";
import { parseInputs } from "./inputs.ts";
import { githubLabels } from "./labels.ts";
import { chooseMeter, FREE_FOR_PUBLIC } from "./meter.ts";
import type { Exit, Runner } from "./runner.ts";
import { type Denial, reserve } from "./tidegate.ts";

export interface Deps {
  readonly runner: Runner;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

/** What main leaves for post, by state name. */
export const STATE = {
  reservationId: "reservation-id",
  meter: "meter",
  startedAt: "started-at",
} as const;

/**
 * The main step: find the job, choose its meter, and reserve its estimated minutes. A denial
 * fails the job, so the jobs that need it are skipped.
 */
export async function main({ runner, sleep }: Deps): Promise<Exit> {
  const parsed = parseInputs(runner);
  if (!parsed.ok) {
    for (const error of parsed.errors) runner.error(error);
    return "failure";
  }
  const inputs = parsed.inputs;
  const outputs = (reserved: boolean, reservationId: string, meter: string) => {
    runner.setOutput("reserved", String(reserved));
    runner.setOutput("reservation-id", reservationId);
    runner.setOutput("meter", meter);
  };
  const unmetered = (meter: string): Exit => {
    outputs(false, "", meter);
    return "success";
  };
  /** Tidegate couldn't decide on the job: continue unmetered, or fail, as the workflow chose. */
  const noDecision = (reason: string, meter: string): Exit => {
    outputs(false, "", meter);
    switch (inputs.ifUnavailable) {
      case "allow":
        runner.warning(
          `${reason} This job continues unmetered, as \`if-unavailable: allow\` says.`,
        );
        return "success";
      case "deny":
        runner.error(`${reason} This job fails, as \`if-unavailable: deny\` says.`);
        return "failure";
    }
  };

  if (inputs.meter === null && runner.env.RUNNER_ENVIRONMENT === "self-hosted") {
    runner.notice(
      "This job runs on a self-hosted runner, whose minutes GitHub doesn't bill, so it isn't metered. Set `meter` to meter it anyway.",
    );
    return unmetered("");
  }

  const github = { env: runner.env, token: inputs.githubToken, sleep };
  const lookup = await findJob(github, inputs.jobId);
  switch (lookup._tag) {
    case "Refused":
      runner.error(`Couldn't read this job from GitHub. ${lookup.reason}`);
      return "failure";
    case "Unavailable":
      return noDecision(`Couldn't read this job from GitHub. ${lookup.reason}`, inputs.meter ?? "");
    case "Found":
      break;
  }
  const job = lookup.job;
  runner.info(
    `This is job ${job.id}, "${job.name}", found ${inputs.jobId === null ? "by its runner" : "by its id"}, on runner group "${job.runnerGroup ?? "none"}" with labels ${job.labels.join(", ")}.`,
  );

  let meter = inputs.meter;
  if (meter === null) {
    const choice = chooseMeter({
      os: runner.env.RUNNER_OS ?? "",
      arch: runner.env.RUNNER_ARCH ?? "",
      group: job.runnerGroup,
      labels: job.labels,
    });
    if (choice._tag === "Unknown") {
      runner.error(choice.reason);
      return "failure";
    }
    meter = choice.meter;
  }

  if (FREE_FOR_PUBLIC.has(meter) && !inputs.countFreeMinutes && (await isPublic(github)) === true) {
    runner.notice(
      `This repository is public, and GitHub doesn't bill public repositories for ${meter}, so this job isn't metered. Set \`count-free-minutes: true\` to meter it anyway.`,
    );
    return unmetered(meter);
  }

  if (inputs.key === null) {
    return noDecision(
      "No Tidegate `key` was given. GitHub gives no secrets to workflows that pull requests from forks start, among others.",
      meter,
    );
  }

  const reservationId = `github-actions:${job.id}`;
  const result = await reserve(
    { url: inputs.url, organization: inputs.organization, key: inputs.key, sleep },
    {
      id: reservationId,
      quantities: { [meter]: inputs.minutes },
      // `Object.fromEntries` defines own properties, so a key such as `__proto__` stays a label.
      labels: Object.fromEntries([...githubLabels(runner.env, job.name), ...inputs.labels]),
    },
  );
  switch (result._tag) {
    case "Granted":
      runner.saveState(STATE.reservationId, reservationId);
      runner.saveState(STATE.meter, meter);
      runner.saveState(STATE.startedAt, String(job.startedAt));
      outputs(true, reservationId, meter);
      runner.info(
        `Tidegate reserved ${inputs.minutes} minutes of ${meter} for this job, as ${reservationId}.`,
      );
      return "success";
    case "Denied":
      runner.error(`Tidegate denied this job: ${result.denial.message}`);
      runner.appendSummary(denialSummary(result.denial, meter, inputs.minutes));
      outputs(false, reservationId, meter);
      return "failure";
    case "Conflict":
      runner.notice(
        `Tidegate already holds ${reservationId} with other quantities or labels, so this job is already counted; the action leaves it as it is.`,
      );
      outputs(false, reservationId, meter);
      return "success";
    case "Refused":
      // A setup mistake, such as a revoked key or a meter the organization lacks, fails the job
      // whatever `if-unavailable` says: under `allow` it would turn metering off unnoticed.
      runner.error(
        `Tidegate refused this job's reservation: ${result.reason}. Check the action's \`key\`, \`organization\` and \`meter\`; this fails the job whatever \`if-unavailable\` says, since it isn't Tidegate being unavailable.`,
      );
      outputs(false, "", meter);
      return "failure";
    case "Unavailable":
      return noDecision(`Tidegate gave no decision on this job. ${result.reason}`, meter);
  }
}

/** The job summary for a denial: which budget refused, and where it stands. */
export function denialSummary(denial: Denial, meter: string, minutes: number): string {
  const amount = (value: number) =>
    denial.unit === "microdollars"
      ? new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 6,
        }).format(value / 1_000_000)
      : `${new Intl.NumberFormat("en-US").format(value)} minutes`;
  // A split's values come from labels, such as branch names, which may hold a table's `|`.
  const split = Object.entries(denial.split).map(
    ([key, value]) => `\`${`${key}=${value}`.replaceAll("`", "'").replaceAll("|", "\\|")}\``,
  );
  const rows = [
    ["Budget", `\`${denial.budget}\``],
    ...(split.length > 0 ? [["For", split.join(", ")]] : []),
    ["Limit", amount(denial.limit)],
    ["Spent this window", amount(denial.spent)],
    [
      "This job asked for",
      denial.unit === "microdollars"
        ? `${amount(denial.requested)}: ${minutes} minutes of \`${meter}\``
        : `${minutes} minutes of \`${meter}\``,
    ],
    ["Resets", `${new Date(denial.windowEnd).toISOString().replace("T", " ").slice(0, 16)} UTC`],
    ...(denial.frozen
      ? [["Frozen", "yes: it refuses everything it counts until an admin unfreezes it"]]
      : []),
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
    "",
  ].join("\n");
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_<>|]/g, (character) => `\\${character}`);
}
