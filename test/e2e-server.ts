// The mock Tidegate for the end-to-end workflow, which runs the action on GitHub's own runners:
// `node test/e2e-server.ts <url file> <log file>` writes its address to the url file once it
// listens, and each request it receives to the log, a JSON line each.
import { appendFileSync, writeFileSync } from "node:fs";
import { startMockTidegate } from "./mock-tidegate.ts";

const [urlFile, logFile] = process.argv.slice(2);
if (!urlFile || !logFile) throw new Error("usage: e2e-server.ts <url file> <log file>");
writeFileSync(logFile, "");
const tidegate = await startMockTidegate({
  organization: "org_e2e",
  key: "tg_e2e",
  onReceive: (received) => appendFileSync(logFile, `${JSON.stringify(received)}\n`),
});
writeFileSync(urlFile, tidegate.url);
