/**
 * Action-runner entrypoint: binds env/config and executes runAction.
 * Runs under `node --experimental-strip-types` (node ≥22) — zero build step.
 *
 * Env contract (set by the composite action):
 *   INPUT_API_BASE / INPUT_URL / INPUT_PERSONA / INPUT_GOAL / INPUT_MODELS / INPUT_TIMEOUT_MINUTES
 *   LILUSER_API_KEY        — api key; absent ⇒ skip gracefully (notice, exit 0)
 *   GITHUB_TOKEN            — for the sticky PR comment
 *   GITHUB_REPOSITORY, GITHUB_EVENT_PATH
 */
import { readFileSync } from "node:fs";
import { runAction } from "./index.ts";

const env = process.env;
const apiKey = env.LILUSER_API_KEY;

if (!apiKey) {
	console.log(
		"::notice::LILUSER_API_KEY secret not set — skipping tryitfor run. " +
			"Add it under repo Settings → Secrets and variables → Actions.",
	);
	process.exit(0);
}

let issueNumber: number | undefined;
if (env.GITHUB_EVENT_PATH) {
	try {
		const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as {
			pull_request?: { number: number };
		};
		issueNumber = event.pull_request?.number;
	} catch {
		console.log("::warning::could not parse GITHUB_EVENT_PATH — skipping PR comment");
	}
}

const outcome = await runAction({
	apiBase: env.INPUT_API_BASE ?? "https://api.liluser.dev",
	apiKey: apiKey!,
	url: env.INPUT_URL ?? "",
	persona: env.INPUT_PERSONA ?? "first-time-operator",
	goal: env.INPUT_GOAL,
	models: env.INPUT_MODELS,
	timeoutMs: Number(env.INPUT_TIMEOUT_MINUTES ?? "10") * 60_000,
	log: (m) => console.log(m),
	github:
		env.GITHUB_TOKEN && env.GITHUB_REPOSITORY && issueNumber
			? {
					token: env.GITHUB_TOKEN,
					repo: env.GITHUB_REPOSITORY,
					issueNumber,
				}
			: undefined,
});

console.log(`run ${outcome.runId}: ${outcome.status}` +
	(outcome.reportUrl ? ` — ${outcome.reportUrl}` : "") +
	(outcome.commentPosted ? " (PR comment posted)" : ""));
process.exit(0);
