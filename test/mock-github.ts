import { createServer } from "node:http";

// A stand-in for the three GitHub REST endpoints the action reads: a job by id, a run attempt's
// jobs (paginated as GitHub does, by `per_page` and `page`), and the repository.

export interface JobFixture {
  readonly id: number;
  readonly name: string;
  readonly status: "queued" | "in_progress" | "completed";
  readonly started_at: string;
  readonly labels: readonly string[];
  readonly runner_name: string | null;
  readonly runner_group_name: string | null;
}

export interface MockGitHubOptions {
  readonly repository: string;
  readonly runId: number;
  readonly attempt: number;
  readonly token: string;
  readonly jobs: readonly JobFixture[];
  readonly private: boolean;
}

export interface MockGitHub {
  readonly url: string;
  readonly paths: string[];
  close(): Promise<void>;
}

export async function startMockGitHub(options: MockGitHubOptions): Promise<MockGitHub> {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    paths.push(url.pathname + url.search);
    const answer = (status: number, json: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(json));
    };
    if (request.headers.authorization !== `Bearer ${options.token}`) {
      return answer(403, { message: "Resource not accessible by integration" });
    }
    const repo = `/repos/${options.repository}`;
    if (url.pathname === repo)
      return answer(200, { full_name: options.repository, private: options.private });
    const byId = url.pathname.match(new RegExp(`^${repo}/actions/jobs/(\\d+)$`));
    if (byId) {
      const job = options.jobs.find((candidate) => String(candidate.id) === byId[1]);
      return job ? answer(200, job) : answer(404, { message: "Not Found" });
    }
    if (url.pathname === `${repo}/actions/runs/${options.runId}/attempts/${options.attempt}/jobs`) {
      const perPage = Math.min(Number(url.searchParams.get("per_page") ?? "30"), 100);
      const page = Number(url.searchParams.get("page") ?? "1");
      const jobs = options.jobs.slice((page - 1) * perPage, page * perPage);
      return answer(200, { total_count: options.jobs.length, jobs });
    }
    return answer(404, { message: "Not Found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The mock isn't listening on a port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    paths,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
