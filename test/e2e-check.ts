// Checks what the action did in the end-to-end workflow: what it reserved, with which labels,
// and its outputs. `node test/e2e-check.ts <log file>`, with the expectations in the environment.
import { readFileSync } from "node:fs";
import { isObject } from "../src/json.ts";

const [logFile] = process.argv.slice(2);
const env = process.env;
const failures: string[] = [];
const expect = (what: string, actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

const requests: unknown[] = readFileSync(logFile ?? "", "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line): unknown => JSON.parse(line));
const reserved = env.EXPECT_RESERVED === "true";
const reservationId = `github-actions:${env.JOB_ID ?? ""}`;

expect("outputs.reserved", env.OUTPUT_RESERVED, env.EXPECT_RESERVED);
expect("outputs.meter", env.OUTPUT_METER, env.EXPECT_METER);
expect("outputs.reservation-id", env.OUTPUT_RESERVATION_ID, reserved ? reservationId : "");
expect("requests", requests.length, reserved ? 1 : 0);

const request = requests[0];
if (reserved && isObject(request) && isObject(request.body)) {
  const body = request.body;
  expect("path", request.path, "/tenants/org_e2e/reservations");
  expect("id", body.id, reservationId);
  expect("quantities", body.quantities, { [env.EXPECT_METER ?? ""]: 5 });
  const labels = isObject(body.labels) ? body.labels : {};
  expect("github.repository", labels["github.repository"], env.GITHUB_REPOSITORY);
  expect("github.workflow", labels["github.workflow"], ".github/workflows/ci.yml");
  expect("github.job", labels["github.job"], env.EXPECT_JOB_NAME);
  expect("github.actor", labels["github.actor"], env.GITHUB_ACTOR);
  expect("github.event", labels["github.event"], env.GITHUB_EVENT_NAME);
  expect("github.branch", labels["github.branch"], env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME);
  expect("extra label", labels["suite"], "e2e");
}

if (failures.length > 0) {
  for (const failure of failures) console.log(`::error::${failure}`);
  process.exit(1);
}
console.log(
  `The action did as expected: ${reserved ? `reserved ${reservationId}` : "reserved nothing"}.`,
);
