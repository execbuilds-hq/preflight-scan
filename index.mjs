// PreFlight scan: starts a scan after a deploy, waits for it, and reports. No dependencies.
import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const POLL_MS = 10_000;
const FAIL_ON = ["none", "high", "critical"];
const RANK = { critical: 2, high: 1 };

const input = (env, name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
/** Workflow commands and Markdown are built from server text: keep it on one line and inert. */
export const command = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
export const markdown = (s) => String(s).replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>|&#~!]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Which gate blockers fail the step. */
export function failures(result, failOn) {
  if (failOn === "none" || result.gate?.status !== "failed") return [];
  return result.gate.blockers.filter((b) => (RANK[b.severity] ?? 0) >= RANK[failOn]);
}

/** Logs and summaries of a public repository are public: say how many problems there are, not which. */
export function isPublic(env, read = readFileSync) {
  try {
    const repo = JSON.parse(read(env.GITHUB_EVENT_PATH, "utf8")).repository;
    return repo?.private !== true;
  } catch {
    return true;
  }
}

export function summary(result, { hide, failOn }) {
  const lines = [`## PreFlight: ${markdown(result.host)} is ${markdown(result.grade)} (${Number(result.score)} / 100)`, ""];
  const list = (items) => items.map((f) => `- **${markdown(f.severity)}** ${markdown(f.title)}`);
  const n = result.newFindings.length;
  lines.push(n ? `${n} new problem${n === 1 ? "" : "s"} since the last scan.` : "No new problems since the last scan.");
  if (n && !hide) lines.push("", ...list(result.newFindings));
  const gate = result.gate;
  if (gate?.status === "failed") {
    lines.push("", `**Gate closed:** ${gate.blockers.length} problem${gate.blockers.length === 1 ? "" : "s"} to fix, or accept on the site's Deploys tab.`);
    if (!hide) lines.push("", ...list(gate.blockers));
  } else if (gate?.status === "passed" && failOn !== "none") lines.push("", "**Gate open.**");
  if (hide && (n || gate?.blockers?.length)) lines.push("", "The problems aren't named here because this repository is public.");
  lines.push("", `[Open the report](${result.reportUrl})`, "");
  return lines.join("\n");
}

export async function run({ env = process.env, fetch: request = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = console.log, write = appendFileSync, read = readFileSync } = {}) {
  const warn = (m) => log(`::warning title=PreFlight::${command(m)}`);
  const error = (m) => log(`::error title=PreFlight::${command(m)}`);
  const output = (name, value) => {
    if (!env.GITHUB_OUTPUT) return;
    const end = `end_${randomUUID()}`;
    write(env.GITHUB_OUTPUT, `${name}<<${end}\n${value}\n${end}\n`);
  };

  const token = input(env, "token");
  const failOn = input(env, "fail-on").toLowerCase() || "none";
  const seconds = Number(input(env, "timeout") || 600);
  const base = (input(env, "url") || "https://preflight.execbuilds.com").replace(/\/+$/, "");
  if (!token) {
    error("No token. Create one on the site's Deploys tab, save it as a repository secret, and pass it as `token`. Workflows started from forks don't get secrets.");
    return 1;
  }
  log(`::add-mask::${command(token)}`);
  if (!FAIL_ON.includes(failOn)) {
    error(`fail-on must be none, high or critical, not "${failOn}".`);
    return 1;
  }
  if (!Number.isFinite(seconds) || seconds < 30) {
    error("timeout must be a number of seconds, 30 or more.");
    return 1;
  }
  if (!base.startsWith("https://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) {
    error("url must start with https://, so the token isn't sent in the clear.");
    return 1;
  }

  const deadline = now() + seconds * 1000;
  const headers = { authorization: `Bearer ${token}`, "user-agent": "preflight-scan-action" };
  /** One call, retried a few times on network errors and 5xx. Returns { status, body }. */
  const call = async (path, method) => {
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      let body = {};
      try {
        const res = await request(`${base}${path}`, { method, headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
        status = res.status;
        body = await res.json().catch(() => ({}));
      } catch (err) {
        body = { message: `PreFlight couldn't be reached (${err instanceof Error ? err.message : err}).` };
      }
      if ((status > 0 && status < 500) || body.error === "scans_paused" || attempt >= 4 || now() >= deadline) return { status, body };
      await sleep(5_000 * attempt);
    }
  };

  const start = await call("/api/hooks/deploy", "POST");
  // A wrong token is a setup mistake to fix. Everything else on PreFlight's side must not break a deploy.
  if (start.status === 401) {
    error(start.body.message ?? "This deploy token isn't valid.");
    return 1;
  }
  if (start.status !== 202 || !start.body.scan) {
    warn(`Not scanned. ${start.body.message ?? `PreFlight answered ${start.status}.`}${start.body.upgradeUrl ? ` ${start.body.upgradeUrl}` : ""}`);
    return 0;
  }
  log(start.body.message ?? "Scan queued.");

  const path = `/api/hooks/deploy/status?scan=${encodeURIComponent(start.body.scan)}`;
  let result;
  for (;;) {
    if (now() >= deadline) {
      warn(`No result after ${seconds} seconds. The scan carries on; its result will be on the site's page.`);
      return 0;
    }
    await sleep(POLL_MS);
    const res = await call(path, "GET");
    if (res.status === 429) {
      await sleep(30_000);
      continue;
    }
    if (res.status !== 200) {
      warn(`The result couldn't be read. ${res.body.message ?? `PreFlight answered ${res.status}.`}`);
      return 0;
    }
    if (res.body.status === "done" || res.body.status === "failed") {
      result = res.body;
      break;
    }
  }
  if (result.status === "failed") {
    warn(`The scan didn't finish, so the deploy gate wasn't checked. ${result.error ?? ""}`);
    return 0;
  }

  output("grade", result.grade);
  output("score", result.score);
  output("new-findings", result.newFindings.length);
  output("gate", result.gate?.status ?? "off");
  output("report-url", result.reportUrl);
  if (env.GITHUB_STEP_SUMMARY) write(env.GITHUB_STEP_SUMMARY, summary(result, { hide: isPublic(env, read), failOn }));
  log(`${result.host}: grade ${result.grade}, ${result.score} / 100, ${result.newFindings.length} new. ${result.reportUrl}`);

  if (failOn !== "none" && result.gate?.status === "off") {
    warn(result.gate.reason === "plan" ? `fail-on: ${failOn} did nothing, because the deploy gate is part of Pro. ${base}/dashboard/settings/billing` : `fail-on: ${failOn} did nothing, because the deploy gate is off for this site. Turn it on in the site's Deploys tab.`);
  }
  const blocking = failures(result, failOn);
  if (blocking.length) {
    error(`Gate closed: ${blocking.length} ${failOn === "critical" ? "critical" : "critical or high"} problem${blocking.length === 1 ? "" : "s"} to fix, or accept on the site's Deploys tab. ${result.reportUrl}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await run();
