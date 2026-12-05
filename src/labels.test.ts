import { describe, expect, it } from "vitest";
import { githubLabels, workflowPath } from "./labels.ts";

const push = {
  GITHUB_REPOSITORY: "acme/widgets",
  GITHUB_WORKFLOW_REF: "acme/widgets/.github/workflows/release.yml@refs/heads/main",
  GITHUB_ACTOR: "grace",
  GITHUB_EVENT_NAME: "push",
  GITHUB_HEAD_REF: "",
  GITHUB_REF_NAME: "main",
};

describe("githubLabels", () => {
  it("labels a push by its ref", () => {
    expect(Object.fromEntries(githubLabels(push, "build"))).toEqual({
      "github.repository": "acme/widgets",
      "github.workflow": ".github/workflows/release.yml",
      "github.job": "build",
      "github.actor": "grace",
      "github.event": "push",
      "github.branch": "main",
    });
  });

  it("labels a pull request by its head branch, not its merge ref", () => {
    const labels = githubLabels(
      { ...push, GITHUB_HEAD_REF: "grace/fix", GITHUB_REF_NAME: "12/merge" },
      "build",
    );
    expect(labels.get("github.branch")).toBe("grace/fix");
  });

  it("leaves out a fact the runner didn't give, and cuts one past 256 characters", () => {
    const long = "é".repeat(300);
    const labels = githubLabels({ ...push, GITHUB_ACTOR: undefined }, long);
    expect(labels.has("github.actor")).toBe(false);
    expect(labels.get("github.job")).toBe("é".repeat(256));
  });
});

describe("workflowPath", () => {
  it.each([
    ["acme/widgets/.github/workflows/ci.yml@refs/heads/main", ".github/workflows/ci.yml"],
    ["acme/widgets/.github/workflows/ci.yml@refs/tags/v1@x", ".github/workflows/ci.yml"],
    ["acme/widgets/.github/workflows/a@b.yaml@refs/heads/main", ".github/workflows/a@b.yaml"],
    ["other/repo/.github/workflows/ci.yml@refs/heads/main", "other/repo/.github/workflows/ci.yml"],
    ["", ""],
  ])("reads %s as %s", (ref, path) => {
    expect(workflowPath(ref, "acme/widgets")).toBe(path);
  });
});
