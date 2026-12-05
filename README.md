# Tidegate budgets for GitHub Actions minutes

This action meters your GitHub Actions minutes with [Tidegate](https://attune.inc/tidegate/docs),
and stops a workflow when a budget is spent. Put it first in each job. When the job starts, it
reserves the job's estimated minutes against your Tidegate budgets. When the job ends, it
settles the reservation with the minutes GitHub bills. If a budget has no room, the job fails
before it does any work, and GitHub skips the jobs that `needs:` it.

Budgets can cap minutes per person, per repository, per workflow, or per branch, in minutes or in
dollars, and in any window: a day, a week, a month.

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read
      actions: read
    steps:
      - uses: attunehq/tidegate-action@v1
        with:
          organization: org_2xKq9mPz
          key: ${{ secrets.TIDEGATE_KEY }}
          minutes: 30
          if-unavailable: allow
      - uses: actions/checkout@v7
      # ...
```

## What it does and doesn't do

- **It meters each job.** GitHub bills each job on its own, by the runner it ran on, rounded up
  to a whole minute. The action reserves each job on the meter for its runner, labeled with
  the repository, workflow, job, actor, event, and branch. It settles at
  `max(1, ceil(minutes the job ran))`.
- **It stops a workflow at its next job.** A denied job fails within seconds, so it bills about
  one minute. Jobs already running finish, and jobs that don't `needs:` the denied one still
  start, each to be checked by its own copy of the action.
- **It is advisory.** Tidegate can't stop a workflow that doesn't ask it. A pull request can edit
  its own workflow and remove this step, and a workflow without the step isn't metered. Keep a
  [GitHub budget for Actions](https://docs.github.com/en/billing/how-tos/set-up-budgets) with
  **Stop usage when budget limit is reached** as the hard ceiling, and use Tidegate for the
  finer limits under it.
- **It doesn't meter self-hosted runners** unless you name a `meter`, since GitHub doesn't
  bill their minutes.
- **It doesn't meter free minutes** unless you ask: GitHub doesn't bill standard runners in
  public repositories.

## Setup

1. **Meters.** Tidegate counts each of GitHub's runner types on its own meter,
   `github.<runner SKU>.minutes` (see [Meters](#meters)). Each one your jobs use must be
   defined in your Tidegate organization. If one isn't, reservations on it are refused with
   `UnknownMeter`; define it on the Meters page.
2. **A key.** In Tidegate, under Settings, Keys, create a **spender** key. Save it as an
   Actions secret, such as `TIDEGATE_KEY`, in the repository or the organization. One key can
   serve every repository; give a key its own [app](https://attune.inc/tidegate/docs/apps) to
   budget CI apart from your other services.
3. **The workflow.** Add the action as the **first step of every job** you want metered, and:
   - give the job `permissions: actions: read`, so the action can read its own job from
     GitHub's API. When a job sets `permissions`, every permission it doesn't list is `none`,
     so list the others it needs too, such as `contents: read` for `actions/checkout`;
   - set the job's `timeout-minutes` to the same number as `minutes`.

### Why `timeout-minutes` should match `minutes`

The reservation holds `minutes` until the job ends. With `timeout-minutes` set to the same
number, a granted job can't run much past what it reserved: GitHub stops it at the timeout, and
the minute its cleanup rounds into is the most it settles above its estimate. Without a timeout,
a job that runs long settles far above its estimate, which can push its budget past its limit;
later jobs are then denied until the budget's window resets.

## Inputs

| Input                | Required | Default                       | What it is                                                                                                                                                                           |
| -------------------- | -------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `organization`       | yes      |                               | Your Tidegate organization's id, `org_...`. The Keys page shows it.                                                                                                                  |
| `key`                | no       | empty                         | A Tidegate spender key, from a secret. When it's empty, as in pull requests from forks, `if-unavailable` decides.                                                                    |
| `minutes`            | yes      |                               | The job's estimate, in whole minutes. Set `timeout-minutes` to the same.                                                                                                             |
| `if-unavailable`     | yes      |                               | `allow` or `deny`. What happens when the action can't get a decision from Tidegate. See [When Tidegate can't decide](#when-tidegate-cant-decide).                                    |
| `meter`              | no       | chosen from the runner        | The Tidegate meter to charge. Needed for larger runners other than macOS, and to meter a self-hosted runner.                                                                         |
| `labels`             | no       | none                          | Extra labels for budgets to match, one `key=value` per line, at most 10. Keys are up to 64 letters, digits, `.`, `_`, `:`, or `-`; values 1 to 256 characters. `#` starts a comment. |
| `count-free-minutes` | no       | `false`                       | Meter standard runners in public repositories too, which GitHub doesn't bill.                                                                                                        |
| `url`                | no       | `https://tidegate.attune.inc` | Tidegate's address, if you host it yourself.                                                                                                                                         |
| `github-token`       | no       | `${{ github.token }}`         | A token that can read the run's jobs (`actions: read`).                                                                                                                              |
| `job-id`             | no       | `${{ job.check_run_id }}`     | The job's id. Leave it unset. Where it's empty, as on GitHub Enterprise Server versions without `job.check_run_id`, the action finds the job by its runner instead.                  |

## Outputs

| Output           | What it is                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `reserved`       | `true` when the action reserved the job's minutes and will settle them when the job ends.            |
| `reservation-id` | The reservation's id, `github-actions:<job id>`. Empty when the job wasn't metered.                  |
| `meter`          | The meter the job counts against. Empty for a self-hosted runner or when the action couldn't decide. |

## Labels

Every reservation carries these labels, which budgets can narrow and split by:

| Label               | Value                                                                          |
| ------------------- | ------------------------------------------------------------------------------ |
| `github.repository` | `owner/repo`                                                                   |
| `github.workflow`   | The workflow file's path, such as `.github/workflows/ci.yml`                   |
| `github.job`        | The job's name as GitHub shows it, with any matrix values: `test (ubuntu, 24)` |
| `github.actor`      | The login of the person or app that started the run                            |
| `github.event`      | What started the run: `push`, `pull_request`, `schedule`, ...                  |
| `github.branch`     | A pull request's head branch; otherwise the branch or tag the run is on        |

The `labels` input adds your own, such as `team=infra`. A reservation carries at most 16 labels,
so you can add up to 10. Keys starting with `github.` are the action's.

## Meters

Each meter is `github.<SKU>.minutes`, where the SKU is GitHub's name for the runner type on
[its pricing page](https://docs.github.com/en/billing/reference/actions-runner-pricing), with
`_` written as `-`. The action chooses it from the runner when `meter` is empty:

| Runner                                                   | Meter                                |
| -------------------------------------------------------- | ------------------------------------ |
| `ubuntu-slim`                                            | `github.actions-linux-slim.minutes`  |
| Linux x64: `ubuntu-latest`, `ubuntu-24.04`, ...          | `github.actions-linux.minutes`       |
| Linux arm64: `ubuntu-24.04-arm`, ...                     | `github.actions-linux-arm.minutes`   |
| Windows x64: `windows-latest`, ...                       | `github.actions-windows.minutes`     |
| Windows arm64: `windows-11-arm`                          | `github.actions-windows-arm.minutes` |
| macOS: `macos-latest`, `macos-15`, `macos-15-intel`, ... | `github.actions-macos.minutes`       |
| macOS large: `macos-latest-large`, `macos-15-large`, ... | `github.macos-l.minutes`             |
| macOS xlarge: `macos-latest-xlarge`, `macos-15-xlarge`   | `github.macos-xl.minutes`            |

### Larger runners

Linux and Windows larger runners are set up per organization, under names you choose, so the
action can't tell which size a job ran on. It fails the job and asks for a `meter`. Name the meter
for its SKU:

```yaml
runs-on: ubuntu-latest-8-cores
steps:
  - uses: attunehq/tidegate-action@v1
    with:
      organization: org_2xKq9mPz
      key: ${{ secrets.TIDEGATE_KEY }}
      minutes: 20
      if-unavailable: deny
      meter: github.linux-8-core.minutes
```

The larger runners' meters are `github.linux-{2-core-advanced,4-core,8-core,16-core,32-core,64-core,96-core}.minutes`,
`github.linux-{2,4,8,16,32,64}-core-arm.minutes`, `github.windows-{4,8,16,32,64,96}-core.minutes`,
`github.windows-{2,4,8,16,32,64}-core-arm.minutes`, `github.linux-4-core-gpu.minutes`, and
`github.windows-4-core-gpu.minutes`.

### Free minutes

GitHub doesn't bill standard runners in public repositories, so in a public repository the
action skips jobs on the six standard meters (the first six above) with a notice. Set
`count-free-minutes: true` to meter them anyway, to cap usage rather than cost. Larger runners,
including macOS large and xlarge, are billed in public repositories too, and are always metered.

## When Tidegate can't decide

`if-unavailable` has no default. You choose, for each workflow, what happens when the action can't
get a decision:

- **`allow`**: the job continues, unmetered, with a warning. Choose this where a blocked CI
  costs more than some unmetered minutes.
- **`deny`**: the job fails. Choose this for spend that must never pass its budget.

It applies when:

- **no `key` is given.** GitHub gives no secrets to workflows started by pull requests from
  forks, or by Dependabot. With `allow`, those jobs run unmetered; with `deny`, they fail.
- **Tidegate can't be reached**, or is overloaded, after retries over about seven seconds.
- **Tidegate answers something this action doesn't expect**, such as a server error. The
  warning or error quotes Tidegate's answer.
- **GitHub's API can't be reached** to read the job.

It doesn't apply to mistakes in the setup, which fail the job whatever it says, since under
`allow` they would turn metering off without anyone noticing: an invalid input, a token without
`actions: read`, a larger runner without a `meter`, or Tidegate refusing the request itself, such
as a revoked key (401) or a meter your organization doesn't define (`UnknownMeter`). The error
quotes Tidegate's answer.

Settling never fails a job. If the settlement can't be made, the action warns, and the
reservation stays charged at its estimate, which is about the most the job could run when
`timeout-minutes` matches `minutes`.

## Re-runs, and other things that reserve

The reservation's id is `github-actions:<job id>`. Job ids are unique across GitHub, and each
re-run gets new ones, so a re-run is metered again, as GitHub bills it again. If the id is
already held with other quantities or labels, the action takes the job as already counted: it
continues, with a notice, and doesn't settle.

## Budget recipes

Define budgets on Tidegate's Budgets page, or through its API with a **manager** key or an
agent; see [Budgets](https://attune.inc/tidegate/docs/budgets). The page's New budget form
counts in dollars and needs prices on the meters (see the dollar recipe below); Advanced narrows a
budget to labels or splits it. The API also takes budgets in minutes, as below.

Each recipe is a `POST` to `/tenants/{organization}/budgets`:

```sh
curl -X POST https://tidegate.attune.inc/tenants/$TIDEGATE_ORGANIZATION/budgets \
  -H "Authorization: Bearer $TIDEGATE_MANAGER_KEY" \
  -H "Content-Type: application/json" \
  -d @budget.json
```

Windows repeat from their `anchor`, in epoch milliseconds; `1767225600000` is midnight UTC on
January 1, 2026, so a daily window resets at midnight UTC.

### Each person, 2 hours of Linux a day

Split by `github.actor`, one budget caps each person apart, each at the full limit:

```json
{
  "id": "ci-linux-per-person-daily",
  "meters": ["github.actions-linux.minutes"],
  "unit": "units",
  "limit": 120,
  "app": null,
  "environment": null,
  "labels": {},
  "splitBy": ["github.actor"],
  "window": { "length": { "_tag": "Duration", "milliseconds": 86400000 }, "anchor": 1767225600000 }
}
```

### One repository, 3,000 minutes a month

Narrowed to the label `github.repository`, a budget counts only that repository's jobs:

```json
{
  "id": "ci-widgets-monthly",
  "meters": ["github.actions-linux.minutes"],
  "unit": "units",
  "limit": 3000,
  "app": null,
  "environment": null,
  "labels": { "github.repository": "acme/widgets" },
  "splitBy": [],
  "window": { "length": { "_tag": "Months", "count": 1 }, "anchor": 1767225600000 }
}
```

### $500 a month across every runner

Minutes on different runners cost different amounts, so a budget across them counts dollars, at
each meter's [price](https://attune.inc/tidegate/docs/prices). Price each meter from GitHub's
pricing page, as micro-dollars per minute; Linux at $0.006 a minute is:

```sh
curl -X POST https://tidegate.attune.inc/tenants/$TIDEGATE_ORGANIZATION/prices \
  -H "Authorization: Bearer $TIDEGATE_MANAGER_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "meter": "github.actions-linux.minutes", "startsAt": 1767225600000, "microdollars": 6000, "units": 1 }'
```

Then budget the meters together, with the limit in micro-dollars. Split it by `github.actor` or
narrow it by `github.repository` as above to cap dollars per person or per repository:

```json
{
  "id": "ci-dollars-monthly",
  "meters": [
    "github.actions-linux.minutes",
    "github.actions-linux-arm.minutes",
    "github.actions-windows.minutes",
    "github.actions-macos.minutes",
    "github.linux-8-core.minutes"
  ],
  "unit": "microdollars",
  "limit": 500000000,
  "app": null,
  "environment": null,
  "labels": {},
  "splitBy": [],
  "window": { "length": { "_tag": "Months", "count": 1 }, "anchor": 1767225600000 }
}
```

## What a denial looks like

The job fails with an error naming the budget, and its summary shows the budget's limit, its
spend this window, what the job asked for, and when the budget resets. To continue, raise the
budget's limit in Tidegate or wait for it to reset, then re-run the workflow.

## Development

`pnpm install`, then `pnpm check` formats, lints, typechecks, tests, and builds `dist`. The action
runs the committed `dist`, so commit it with the source; CI fails when they differ. CI also runs
the action on each of GitHub's standard runners against a mock Tidegate.

## License

[Apache-2.0](LICENSE).
