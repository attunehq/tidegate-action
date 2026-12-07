/** The facts about the job's runner that decide which of GitHub's SKUs bills it. */
export interface RunnerFacts {
  /** `RUNNER_OS`: `Linux`, `Windows`, or `macOS`. */
  readonly os: string;
  /** `RUNNER_ARCH`: `X64` or `ARM64`. */
  readonly arch: string;
  /**
   * The job's runner group, from the jobs API; GitHub's standard runners are in `GitHub Actions`.
   * Null or empty when GitHub hasn't reported it yet, as it sometimes hasn't when the job starts.
   */
  readonly group: string | null;
  /** The job's `runs-on` labels, from the jobs API. */
  readonly labels: readonly string[];
}

export type MeterChoice =
  | { readonly _tag: "Meter"; readonly meter: string }
  | { readonly _tag: "Unknown"; readonly reason: string };

/** The runner group of GitHub's standard hosted runners, and of its macOS larger runners. */
const STANDARD_GROUP = "GitHub Actions";

/**
 * GitHub's own labels for its standard hosted runners (and its macOS larger runners), which no
 * larger or self-hosted runner can take: `ubuntu-latest`, `ubuntu-24.04-arm`, `windows-2025`,
 * `windows-11-arm`, `macos-15-xlarge`, and the like.
 */
const STANDARD_LABEL =
  /^(ubuntu-(latest|slim|\d{2}\.\d{2})(-arm)?|windows-(latest|\d{2,4})(-arm)?|macos-(latest|\d{2})(-intel|-large|-xlarge)?)$/;

/** Tidegate's meter for a GitHub runner SKU, as GitHub's billing names it. */
export function meterOf(sku: string): string {
  return `github.${sku.replaceAll("_", "-")}.minutes`;
}

/**
 * The meters of GitHub's standard runners, which GitHub doesn't bill for public repositories.
 * Larger runners are billed everywhere.
 */
export const FREE_FOR_PUBLIC = new Set(
  [
    "actions_linux",
    "actions_linux_slim",
    "actions_linux_arm",
    "actions_windows",
    "actions_windows_arm",
    "actions_macos",
  ].map(meterOf),
);

/**
 * The meter for a GitHub-hosted runner's minutes. Standard runners are known by their group,
 * OS, and architecture, and macOS larger runners by their labels; larger runners in other groups
 * are configured per organization, so their SKU can't be told from the job and needs `meter`.
 */
export function chooseMeter(facts: RunnerFacts): MeterChoice {
  const unknown = (what: string): MeterChoice => ({
    _tag: "Unknown",
    reason: `${what}, so the action can't tell which of GitHub's runner SKUs bills it. Set \`meter\` to its Tidegate meter, such as \`github.linux-4-core.minutes\` for a 4-core Linux larger runner.`,
  });
  // A group GitHub hasn't reported yet says nothing; the labels decide, as only GitHub's standard
  // runners answer to its own labels.
  const unreported = facts.group === null || facts.group === "";
  const standardLabels =
    facts.labels.length > 0 && facts.labels.every((label) => STANDARD_LABEL.test(label));
  if (unreported ? !standardLabels : facts.group !== STANDARD_GROUP) {
    return unknown(
      `This job runs in the runner group "${facts.group ?? "none"}", not GitHub's standard "${STANDARD_GROUP}" group: it's likely a larger runner`,
    );
  }
  const sku = standardSku(facts);
  if (sku === null) {
    return unknown(
      `This job runs on ${facts.os} ${facts.arch} with labels ${facts.labels.join(", ")}`,
    );
  }
  return { _tag: "Meter", meter: meterOf(sku) };
}

function standardSku({ os, arch, labels }: RunnerFacts): string | null {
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
      // Larger macOS runners are GitHub's own, picked by label: `macos-15-xlarge` is the M2 Pro
      // (`macos_xl`), `macos-15-large` the 12-core Intel (`macos_l`).
      if (labels.some((label) => label.includes("xlarge"))) return "macos_xl";
      if (labels.some((label) => label.endsWith("-large"))) return "macos_l";
      return "actions_macos";
    default:
      return null;
  }
}

/**
 * The minutes GitHub bills a job that started at `startedAt` and ends at `now`, both in epoch
 * milliseconds: each job is rounded up to the whole minute, and bills at least one.
 */
export function billedMinutes(startedAt: number, now: number): number {
  return Math.max(1, Math.ceil((now - startedAt) / 60_000));
}
