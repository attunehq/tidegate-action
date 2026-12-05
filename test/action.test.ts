import { afterEach, describe, expect, it } from "vitest";
import { type Fixture, setup, type Setup, STARTED_AT, THIS_JOB } from "./harness.ts";

let fixture: Fixture | null = null;
afterEach(async () => {
  await fixture?.close();
  fixture = null;
});

async function given(options: Setup = {}): Promise<Fixture> {
  fixture = await setup(options);
  return fixture;
}

const RESERVATIONS = "/tenants/org_acme/reservations";
const SETTLEMENTS = "/tenants/org_acme/settlements";
const LINUX = "github.actions-linux.minutes";

describe("a granted job", () => {
  it("reserves its estimate on the runner's meter, with the GitHub labels and the user's", async () => {
    const f = await given({ env: { INPUT_LABELS: "team=infra\n\n# a comment\ncost-center = 42" } });
    const result = await f.main();

    expect(result.exit).toBe("success");
    expect(f.tidegate.received.filter((r) => r.path === RESERVATIONS).map((r) => r.body)).toEqual([
      {
        id: "github-actions:4242",
        quantities: { [LINUX]: 30 },
        labels: {
          "github.repository": "acme/widgets",
          "github.workflow": ".github/workflows/ci.yml",
          "github.job": "test (ubuntu-latest, 24)",
          "github.actor": "ada",
          "github.event": "pull_request",
          "github.branch": "ada/faster-tests",
          team: "infra",
          "cost-center": "42",
        },
      },
    ]);
    expect(result.outputs).toEqual({
      reserved: "true",
      "reservation-id": "github-actions:4242",
      meter: LINUX,
    });
  });

  it("settles at the minutes GitHub bills, rounded up from the job's start", async () => {
    const f = await given();
    const { state } = await f.main();
    const result = await f.post(state, STARTED_AT + 7 * 60_000 + 30_000);

    expect(f.tidegate.received.filter((r) => r.path === SETTLEMENTS).map((r) => r.body)).toEqual([
      { id: "github-actions:4242", quantities: { [LINUX]: 8 } },
    ]);
    expect(f.tidegate.spent.get(LINUX)).toBe(8);
    expect(result.lines.some((line) => line.startsWith("::warning"))).toBe(false);
  });

  it("finds the job by its runner when no job id is given, across pages of jobs", async () => {
    const others = Array.from({ length: 120 }, (_, index) => ({
      ...THIS_JOB,
      id: 1000 + index,
      name: `shard ${index}`,
      runner_name: `GitHub Actions ${100 + index}`,
    }));
    // The same runner ran an earlier job of the run, now completed.
    const earlier = { ...THIS_JOB, id: 999, status: "completed" as const };
    const f = await given({ jobs: [earlier, ...others, THIS_JOB], env: { "INPUT_JOB-ID": "" } });
    const result = await f.main();

    expect(result.outputs["reservation-id"]).toBe("github-actions:4242");
    expect(f.github.paths.filter((path) => path.includes("/attempts/2/jobs"))).toHaveLength(2);
  });

  it("charges the meter the workflow names, on a runner it can't tell", async () => {
    const larger = { ...THIS_JOB, labels: ["ubuntu-latest-l"], runner_group_name: "larger" };
    const f = await given({ jobs: [larger], env: { INPUT_METER: "github.linux-4-core.minutes" } });
    const result = await f.main();

    expect(result.exit).toBe("success");
    expect(result.outputs.meter).toBe("github.linux-4-core.minutes");
  });
});

describe("a denied job", () => {
  it("fails, names the budget in an error and the job summary, and settles nothing", async () => {
    const f = await given({ limits: { [LINUX]: 100 } });
    f.tidegate.spent.set(LINUX, 90);
    const result = await f.main();

    expect(result.exit).toBe("failure");
    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /^::error title=Tidegate::Tidegate denied this job: budget github.actions-linux.minutes-cap has 90 of its 100/,
      ),
    );
    expect(result.summary).toContain("| Budget | `github.actions-linux.minutes-cap` |");
    expect(result.summary).toContain("| Limit | 100 minutes |");
    expect(result.summary).toContain("| Spent this window | 90 minutes |");
    expect(result.summary).toContain(
      "| This job asked for | 30 minutes of `github.actions-linux.minutes` |",
    );
    expect(result.state).toEqual({});

    await f.post(result.state, STARTED_AT + 60_000);
    expect(f.tidegate.received.filter((r) => r.path === SETTLEMENTS)).toEqual([]);
  });
});

describe("a job whose reservation id is already held", () => {
  it("counts as covered: it continues, and post settles nothing", async () => {
    const f = await given();
    f.tidegate.reservations.set("github-actions:4242", {
      quantities: { [LINUX]: 12 },
      labels: { "github.repository": "acme/widgets" },
      settled: null,
    });
    const result = await f.main();

    expect(result.exit).toBe("success");
    expect(result.lines).toContainEqual(
      expect.stringMatching(/^::notice title=Tidegate::Tidegate already holds github-actions:4242/),
    );
    expect(result.outputs).toEqual({
      reserved: "false",
      "reservation-id": "github-actions:4242",
      meter: LINUX,
    });
    expect(result.state).toEqual({});
  });
});

describe("when Tidegate gives no decision", () => {
  it("retries what fails in passing, so a reservation after two outages is granted once", async () => {
    const f = await given({ faults: ["unavailable", "drop"] });
    const result = await f.main();

    expect(result.exit).toBe("success");
    expect(f.tidegate.received.filter((r) => r.path === RESERVATIONS)).toHaveLength(3);
    expect(f.tidegate.spent.get(LINUX)).toBe(30);
  });

  it("waits as long as the load gate's Retry-After asks", async () => {
    const f = await given({ faults: ["busy"] });
    await f.main();
    expect(f.sleeps).toEqual([3_000]);
  });

  it("continues unmetered with a warning under if-unavailable: allow", async () => {
    const f = await given({
      faults: ["unavailable", "unavailable", "unavailable", "unavailable"],
      env: { "INPUT_IF-UNAVAILABLE": "allow" },
    });
    const result = await f.main();

    expect(result.exit).toBe("success");
    expect(f.tidegate.received).toHaveLength(4);
    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /^::warning title=Tidegate::Tidegate gave no decision on this job\. HTTP 503: Unavailable: Tidegate is busy\. This job continues unmetered/,
      ),
    );
    expect(result.outputs.reserved).toBe("false");
    expect(result.state).toEqual({});
  });

  it("fails the job under if-unavailable: deny", async () => {
    const f = await given({ faults: ["unavailable", "unavailable", "unavailable", "unavailable"] });
    const result = await f.main();

    expect(result.exit).toBe("failure");
    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /^::error title=Tidegate::Tidegate gave no decision.*This job fails, as `if-unavailable: deny` says\.$/,
      ),
    );
  });

  it("fails the job when Tidegate refuses the request itself, even under if-unavailable: allow", async () => {
    for (const fault of ["unauthorized", "unknown-meter"] as const) {
      const f = await given({ faults: [fault], env: { "INPUT_IF-UNAVAILABLE": "allow" } });
      const result = await f.main();

      expect(result.exit).toBe("failure");
      expect(f.tidegate.received).toHaveLength(1);
      expect(result.lines).toContainEqual(
        expect.stringMatching(
          fault === "unauthorized" ? /HTTP 401: Unauthorized/ : /HTTP 422: UnknownMeter/,
        ),
      );
      expect(result.lines).toContainEqual(
        expect.stringContaining("whatever `if-unavailable` says"),
      );
      expect(result.state).toEqual({});
      await f.close();
    }
  });

  it("applies if-unavailable without calling Tidegate when no key is given, as for a fork", async () => {
    for (const [choice, exit] of [
      ["allow", "success"],
      ["deny", "failure"],
    ] as const) {
      const f = await given({ env: { INPUT_KEY: "", "INPUT_IF-UNAVAILABLE": choice } });
      const result = await f.main();
      expect(result.exit).toBe(exit);
      expect(result.lines).toContainEqual(expect.stringContaining("No Tidegate `key` was given"));
      expect(result.outputs).toEqual({ reserved: "false", "reservation-id": "", meter: LINUX });
      expect(f.tidegate.received).toEqual([]);
      await f.close();
      fixture = null;
    }
  });
});

describe("settling", () => {
  it("retries a settlement whose connection dropped", async () => {
    const f = await given();
    const { state } = await f.main();
    f.tidegate.faults.push("drop", "unavailable");
    const result = await f.post(state, STARTED_AT + 60_000);

    expect(f.tidegate.received.filter((r) => r.path === SETTLEMENTS)).toHaveLength(3);
    expect(f.tidegate.spent.get(LINUX)).toBe(1);
    expect(result.lines.some((line) => line.startsWith("::warning"))).toBe(false);
  });

  it("warns, and never throws, when the settlement can't be made", async () => {
    const f = await given();
    const { state } = await f.main();
    f.tidegate.faults.push("unavailable", "unavailable", "unavailable", "unavailable");
    const result = await f.post(state, STARTED_AT + 60_000);

    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /^::warning title=Tidegate::Couldn't settle github-actions:4242 at 1 minutes, so it stays charged at its estimate\. HTTP 503/,
      ),
    );
    expect(f.tidegate.spent.get(LINUX)).toBe(30);
  });

  it("keeps a settlement something else already made", async () => {
    const f = await given();
    const { state } = await f.main();
    const held = f.tidegate.reservations.get("github-actions:4242");
    if (held) held.settled = { [LINUX]: 5 };
    const result = await f.post(state, STARTED_AT + 60_000);

    expect(result.lines).toContainEqual(
      expect.stringMatching(/^::notice title=Tidegate::Tidegate had already settled/),
    );
  });
});

describe("jobs that aren't metered", () => {
  it("skips a standard runner in a public repository, which GitHub doesn't bill", async () => {
    const f = await given({ private: false });
    const result = await f.main();

    expect(result.exit).toBe("success");
    expect(result.outputs).toEqual({ reserved: "false", "reservation-id": "", meter: LINUX });
    expect(f.tidegate.received).toEqual([]);
  });

  it("meters it anyway with count-free-minutes", async () => {
    const f = await given({ private: false, env: { "INPUT_COUNT-FREE-MINUTES": "true" } });
    const result = await f.main();
    expect(result.outputs.reserved).toBe("true");
  });

  it("meters a larger runner in a public repository, which GitHub does bill", async () => {
    const xl = { ...THIS_JOB, labels: ["macos-15-xlarge"] };
    const f = await given({
      private: false,
      jobs: [xl],
      env: { RUNNER_OS: "macOS", RUNNER_ARCH: "ARM64" },
    });
    const result = await f.main();
    expect(result.outputs).toEqual({
      reserved: "true",
      "reservation-id": "github-actions:4242",
      meter: "github.macos-xl.minutes",
    });
  });

  it("skips a self-hosted runner without asking GitHub or Tidegate", async () => {
    const f = await given({ env: { RUNNER_ENVIRONMENT: "self-hosted" } });
    const result = await f.main();

    expect(result.exit).toBe("success");
    expect(result.lines).toContainEqual(
      expect.stringMatching(/^::notice title=Tidegate::This job runs on a self-hosted runner/),
    );
    expect(f.github.paths).toEqual([]);
    expect(f.tidegate.received).toEqual([]);
  });
});

describe("jobs the action can't meter as configured", () => {
  it("fails on a larger runner in its own group, asking for a meter", async () => {
    const larger = { ...THIS_JOB, labels: ["ubuntu-latest-l"], runner_group_name: "Default" };
    const f = await given({ jobs: [larger] });
    const result = await f.main();

    expect(result.exit).toBe("failure");
    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /^::error title=Tidegate::This job runs in the runner group "Default".*Set `meter`/,
      ),
    );
    expect(f.tidegate.received).toEqual([]);
  });

  it("fails when its token can't read the run's jobs, naming the permission", async () => {
    const f = await given({ env: { "INPUT_GITHUB-TOKEN": "wrong" } });
    const result = await f.main();

    expect(result.exit).toBe("failure");
    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /HTTP 403: Resource not accessible by integration.*`permissions: actions: read`/,
      ),
    );
  });

  it("fails on bad inputs, naming each, before calling anything", async () => {
    const f = await given({ env: { INPUT_MINUTES: "ten", "INPUT_IF-UNAVAILABLE": "" } });
    const result = await f.main();

    expect(result.exit).toBe("failure");
    expect(result.lines.filter((line) => line.startsWith("::error"))).toHaveLength(2);
    expect(f.github.paths).toEqual([]);
  });
});
