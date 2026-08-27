/**
 * S4 (#42): GitHub Action core logic — trigger a run, poll to terminal,
 * build the PR comment, upsert the sticky comment.
 *
 * Pure-ish module: every I/O path goes through injected `fetch` + config,
 * so node:test covers poll/comment logic against a mock HTTP server.
 * The action runner invokes src/run.ts, which binds real env/config here.
 */

export interface ActionConfig {
	/** API base, e.g. https://liluser-api.<acct>.workers.dev (no trailing slash). */
	apiBase: string;
	apiKey: string;
	url: string;
	persona: string;
	goal?: string;
	/** Comma-separated model list, optional. */
	models?: string;
	/** Poll budget in ms (default 10 min). */
	timeoutMs?: number;
	/** Poll interval in ms (default 20s). */
	intervalMs?: number;
	/** GitHub PR comment context — absent ⇒ skip commenting (e.g. no secret). */
	github?: {
		token: string;
		apiBase?: string; // default https://api.github.com
		repo: string; // owner/name
		issueNumber: number;
	};
	/** Injectable for tests. Defaults to global fetch. */
	fetchImpl?: typeof fetch;
	/** Injectable for tests. Defaults to setTimeout-based sleep. */
	sleep?: (ms: number) => Promise<void>;
	/** Log sink (core.info in the runner). */
	log?: (msg: string) => void;
}

export const COMMENT_MARKER = "<!-- liluser-run -->";

export interface RunOutcome {
	runId: string;
	status: "succeeded" | "failed" | "timeout";
	reportUrl?: string;
	commentBody: string;
	commentPosted: boolean;
}

interface RunStatus {
	run_id: string;
	status: string;
	outcome?: string;
	ux_findings?: unknown[];
	artifacts_url?: string;
	report_url?: string;
	cost_usd?: number;
	error?: string;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function createRun(cfg: ActionConfig): Promise<string> {
	const f = cfg.fetchImpl ?? fetch;
	const body: Record<string, unknown> = {
		url: cfg.url,
		persona: cfg.persona,
	};
	if (cfg.goal) body.goal = cfg.goal;
	if (cfg.models)
		body.models = cfg.models.split(",").map((m) => m.trim()).filter(Boolean);
	const res = await f(`${cfg.apiBase}/v1/runs`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${cfg.apiKey}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
	if (!res.ok)
		throw new Error(`POST /v1/runs: HTTP ${res.status} ${await res.text()}`);
	const j = (await res.json()) as { run_id?: string };
	if (!j.run_id) throw new Error(`POST /v1/runs: no run_id in ${JSON.stringify(j)}`);
	return j.run_id;
}

export async function getRun(cfg: ActionConfig, runId: string): Promise<RunStatus> {
	const f = cfg.fetchImpl ?? fetch;
	const res = await f(`${cfg.apiBase}/v1/runs/${runId}`, {
		headers: { authorization: `Bearer ${cfg.apiKey}` },
	});
	if (!res.ok) throw new Error(`GET /v1/runs/${runId}: HTTP ${res.status}`);
	return (await res.json()) as RunStatus;
}

/** Poll until terminal or the timeout budget expires. */
export async function pollRun(
	cfg: ActionConfig,
	runId: string,
): Promise<{ status: RunStatus; timedOut: boolean }> {
	const deadline = Date.now() + (cfg.timeoutMs ?? 10 * 60_000);
	const interval = cfg.intervalMs ?? 20_000;
	const sleep = cfg.sleep ?? defaultSleep;
	const log = cfg.log ?? (() => {});
	for (;;) {
		const s = await getRun(cfg, runId);
		if (s.status === "succeeded" || s.status === "failed")
			return { status: s, timedOut: false };
		if (Date.now() >= deadline) return { status: s, timedOut: true };
		log(`run ${runId}: ${s.status}…`);
		await sleep(interval);
	}
}

/** Fetch the §5.1 report (S1/#39); 404-tolerant per the advisor resolution. */
export async function fetchReport(
	cfg: ActionConfig,
	runId: string,
): Promise<string | null> {
	const f = cfg.fetchImpl ?? fetch;
	const res = await f(`${cfg.apiBase}/v1/runs/${runId}/report.md`, {
		headers: { authorization: `Bearer ${cfg.apiKey}` },
	});
	if (res.status === 404) return null;
	if (!res.ok)
		throw new Error(`GET /v1/runs/${runId}/report.md: HTTP ${res.status}`);
	return res.text();
}

/** Comment body: report.md verbatim when present (it IS §5.1), else a GET summary. */
export function buildCommentBody(opts: {
	report: string | null;
	status: RunStatus;
	runId: string;
	timedOut: boolean;
}): string {
	const { report, status, runId, timedOut } = opts;
	if (timedOut) {
		const link = status.report_url ?? "";
		return [
			COMMENT_MARKER,
			`🧑‍💻 **liluser** — run \`${runId}\` still in progress after the CI timeout.`,
			"",
			link ? `Full report when ready → ${link}` : "",
			"",
			"_This comment updates in place when the run finishes or on the next CI run._",
		]
			.filter(Boolean)
			.join("\n");
	}
	if (report) {
		// The report already renders the full §5.1 shape; marker on top makes it sticky.
		return `${COMMENT_MARKER}\n${report}`;
	}
	const findings = Array.isArray(status.ux_findings) ? status.ux_findings.length : 0;
	const lines = [
		COMMENT_MARKER,
		`🧑‍💻 **liluser** — run \`${runId}\`: **${status.status}**`,
		"",
	];
	if (status.outcome) lines.push(`Outcome: ${status.outcome}`);
	if (status.error) lines.push(`Error: ${status.error}`);
	lines.push(`Findings: ${findings}`);
	if (status.cost_usd != null) lines.push(`Cost: $${status.cost_usd.toFixed(4)}`);
	if (status.report_url) lines.push("", `Full report → ${status.report_url}`);
	return lines.join("\n");
}

/** Sticky-comment upsert: edit the existing liluser comment or create one. */
export async function upsertComment(
	cfg: ActionConfig,
	body: string,
): Promise<boolean> {
	if (!cfg.github) return false;
	const f = cfg.fetchImpl ?? fetch;
	const api = cfg.github.apiBase ?? "https://api.github.com";
	const base = `${api}/repos/${cfg.github.repo}`;
	const headers = {
		authorization: `Bearer ${cfg.github.token}`,
		accept: "application/vnd.github+json",
		"content-type": "application/json",
	};
	const list = await f(`${base}/issues/${cfg.github.issueNumber}/comments?per_page=100`, {
		headers,
	});
	if (!list.ok)
		throw new Error(`list comments: HTTP ${list.status} ${await list.text()}`);
	const comments = (await list.json()) as { id: number; body?: string }[];
	const existing = comments.find((c) => c.body?.includes(COMMENT_MARKER));
	if (existing) {
		const r = await f(`${base}/issues/comments/${existing.id}`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ body }),
		});
		if (!r.ok) throw new Error(`update comment: HTTP ${r.status}`);
		return true;
	}
	const r = await f(`${base}/issues/${cfg.github.issueNumber}/comments`, {
		method: "POST",
		headers,
		body: JSON.stringify({ body }),
	});
	if (!r.ok) throw new Error(`create comment: HTTP ${r.status}`);
	return true;
}

/** Full flow. Always resolves — the action exits 0 regardless (no fail-on yet). */
export async function runAction(cfg: ActionConfig): Promise<RunOutcome> {
	const log = cfg.log ?? (() => {});
	const runId = await createRun(cfg);
	log(`run created: ${runId}`);
	const { status, timedOut } = await pollRun(cfg, runId);
	let report: string | null = null;
	if (!timedOut && status.status === "succeeded") {
		report = await fetchReport(cfg, runId);
	}
	const commentBody = buildCommentBody({ report, status, runId, timedOut });
	const commentPosted = await upsertComment(cfg, commentBody);
	return {
		runId,
		status: timedOut ? "timeout" : (status.status as "succeeded" | "failed"),
		reportUrl: status.report_url,
		commentBody,
		commentPosted,
	};
}
