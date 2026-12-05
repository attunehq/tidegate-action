import type { Env } from "./runner.ts";

/**
 * The labels the action puts on every reservation, so budgets can narrow and split by them.
 * Their keys are shared with anything else that reserves a job's minutes, so a budget counts a
 * job the same whichever reserved it; keep them exact.
 */
export function githubLabels(env: Env, jobName: string): Map<string, string> {
  const repository = env.GITHUB_REPOSITORY ?? "";
  const labels = new Map<string, string>();
  const add = (key: string, value: string) => {
    // Tidegate takes values of 1 to 256 characters (code points): an empty fact is left out,
    // a long one cut.
    if (value !== "") labels.set(key, Array.from(value).slice(0, 256).join(""));
  };
  add("github.repository", repository);
  add("github.workflow", workflowPath(env.GITHUB_WORKFLOW_REF ?? "", repository));
  add("github.job", jobName);
  add("github.actor", env.GITHUB_ACTOR ?? "");
  add("github.event", env.GITHUB_EVENT_NAME ?? "");
  // A pull request's own ref is `123/merge`; its head branch is what people know it by.
  add("github.branch", env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || "");
  return labels;
}

/**
 * The workflow file's path in its repository, from `GITHUB_WORKFLOW_REF`, which is
 * `owner/repo/.github/workflows/ci.yml@refs/heads/main`.
 */
export function workflowPath(workflowRef: string, repository: string): string {
  // A ref may hold `@`, and so, rarely, may a file name; the path ends at its `.yml` or `.yaml`.
  const path = /^(.*?\.ya?ml)@/.exec(workflowRef)?.[1] ?? workflowRef.split("@")[0] ?? "";
  const prefix = `${repository}/`;
  return repository !== "" && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}
