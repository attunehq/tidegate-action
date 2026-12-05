import { describe, expect, it } from "vitest";
import { parseInputs } from "./inputs.ts";

const valid: Record<string, string> = {
  organization: "org_acme",
  key: "tg_secret",
  url: "https://tidegate.example.com/",
  minutes: "30",
  "if-unavailable": "allow",
  meter: "",
  labels: "",
  "count-free-minutes": "false",
  "github-token": "gh_token",
  "job-id": "4242",
};

const parse = (overrides: Record<string, string>) =>
  parseInputs({ input: (name) => (overrides[name] ?? valid[name] ?? "").trim() });

/** The problems the inputs have, or [] when they parse. */
const problems = (overrides: Record<string, string>) => {
  const parsed = parse(overrides);
  return parsed.ok ? [] : parsed.errors;
};

describe("parseInputs", () => {
  it("reads valid inputs, trimming the url and reading an empty key as none", () => {
    expect(parse({ key: "" })).toEqual({
      ok: true,
      inputs: {
        organization: "org_acme",
        key: null,
        url: "https://tidegate.example.com",
        minutes: 30,
        ifUnavailable: "allow",
        meter: null,
        labels: new Map(),
        countFreeMinutes: false,
        githubToken: "gh_token",
        jobId: 4242,
      },
    });
  });

  it("has no default for if-unavailable", () => {
    expect(problems({ "if-unavailable": "" })).toEqual([
      expect.stringContaining("Set `if-unavailable`"),
    ]);
    expect(problems({ "if-unavailable": "maybe" })).toEqual([
      expect.stringContaining("`allow` or `deny`"),
    ]);
  });

  it.each(["", "0", "-5", "2.5", "ten", "99999999999999999999"])(
    "refuses %j minutes",
    (minutes) => {
      expect(problems({ minutes })).toHaveLength(1);
    },
  );

  it.each(["", "acme", "org_", "org_a-b", `org_${"a".repeat(61)}`])(
    "refuses the organization %j",
    (organization) => {
      expect(problems({ organization })).toHaveLength(1);
    },
  );

  it("refuses a meter id Tidegate wouldn't take", () => {
    expect(problems({ meter: "github actions" })).toHaveLength(1);
    expect(problems({ meter: "m".repeat(129) })).toHaveLength(1);
    expect(problems({ meter: "m".repeat(128) })).toEqual([]);
  });

  it("reads one label a line, splitting at the first =", () => {
    const parsed = parse({ labels: "team = infra\n# skipped\n\nquery=a=b\r\n__proto__=x" });
    expect(parsed.ok && [...parsed.inputs.labels]).toEqual([
      ["team", "infra"],
      ["query", "a=b"],
      ["__proto__", "x"],
    ]);
  });

  it.each([
    ["no-equals", "has no `=`"],
    ["bad key=1", "isn't one Tidegate takes"],
    [`${"k".repeat(65)}=1`, "isn't one Tidegate takes"],
    ["github.actor=me", "keeps for its own labels"],
    ["a=1\na=2", "is given twice"],
    ["a=", "1 to 256"],
    [`a=${"v".repeat(257)}`, "1 to 256"],
  ])("refuses the labels %j", (labels, problem) => {
    expect(problems({ labels })).toEqual([expect.stringContaining(problem)]);
  });

  it("takes up to 10 labels, since the action adds 6 of the 16", () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, index) => `k${index}=v`).join("\n");
    expect(problems({ labels: lines(10) })).toEqual([]);
    expect(problems({ labels: lines(11) })).toEqual([expect.stringContaining("give at most 10")]);
  });

  it("reports every problem at once", () => {
    expect(
      problems({
        organization: "",
        minutes: "",
        "if-unavailable": "",
        "count-free-minutes": "yes",
      }),
    ).toHaveLength(4);
  });
});
