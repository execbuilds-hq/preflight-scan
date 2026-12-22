import assert from "node:assert/strict";
import { test } from "node:test";
import { command, failures, isPublic, markdown, run, summary } from "../index.mjs";

const done = (over = {}) => ({ scan: "1", host: "app.example", status: "done", grade: "B", score: 80, newFindings: [], gate: { status: "passed", blockers: [] }, reportUrl: "https://p.example/s/x", ...over });
const blocker = (severity) => ({ id: severity, severity, title: `${severity} thing` });
const closed = (severity) => done({ gate: { status: "failed", blockers: [blocker(severity)] } });

/** Runs the action against scripted answers, with a fake clock. */
async function go(answers, inputs = {}, priv = true) {
  const logs = [];
  const files = {};
  const calls = [];
  let t = 0;
  const env = { INPUT_TOKEN: "pfd_secret", INPUT_URL: "https://p.example", GITHUB_OUTPUT: "out", GITHUB_STEP_SUMMARY: "sum", GITHUB_EVENT_PATH: "event" };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  const code = await run({
    env,
    now: () => t,
    sleep: async (ms) => void (t += ms),
    log: (m) => logs.push(m),
    write: (f, s) => (files[f] = (files[f] ?? "") + s),
    read: () => JSON.stringify({ repository: { private: priv } }),
    fetch: async (url, init) => {
      calls.push({ url, init });
      const a = answers.length > 1 ? answers.shift() : answers[0];
      if (a instanceof Error) throw a;
      return { status: a[0], json: async () => a[1] };
    },
  });
  return { code, logs: logs.join("\n"), files, calls };
}
const queued = [202, { scan: "1", message: "Queued." }];

test("waits for the result and writes outputs and a summary", async () => {
  const r = await go([queued, [200, { status: "queued" }], [200, { status: "running" }], [200, done()]]);
  assert.equal(r.code, 0);
  assert.match(r.files.out, /grade<<end_[^\n]+\nB\n/);
  assert.match(r.files.sum, /No new problems/);
  assert.ok(r.calls.every((c) => c.init.headers.authorization === "Bearer pfd_secret" && !c.url.includes("pfd_secret")));
  assert.match(r.logs, /::add-mask::pfd_secret/);
});

test("fail-on decides which severities fail", async () => {
  assert.equal((await go([queued, [200, closed("high")]])).code, 0);
  assert.equal((await go([queued, [200, closed("high")]], { "fail-on": "high" })).code, 1);
  assert.equal((await go([queued, [200, closed("high")]], { "fail-on": "critical" })).code, 0);
  assert.equal((await go([queued, [200, closed("critical")]], { "fail-on": "critical" })).code, 1);
});

test("says so when fail-on can't work", async () => {
  const r = await go([queued, [200, done({ gate: { status: "off", reason: "plan", blockers: [] } })]], { "fail-on": "high" });
  assert.equal(r.code, 0);
  assert.match(r.logs, /::warning.*part of Pro/);
});

test("a wrong token or input fails; PreFlight's own trouble doesn't", async () => {
  assert.equal((await go([[401, { message: "bad" }]])).code, 1);
  assert.equal((await go([queued], { token: "" })).code, 1);
  assert.equal((await go([queued], { "fail-on": "hihg" })).code, 1);
  assert.equal((await go([queued], { url: "http://p.example" })).code, 1);
  for (const answers of [[new Error("offline")], [[503, {}]], [[429, { error: "limit_reached", message: "Used up.", upgradeUrl: "https://p.example/up" }]], [[200, { skipped: true, message: "Not scanned" }]], [queued, [200, { status: "failed", error: "No answer." }]]]) {
    const r = await go(answers, { "fail-on": "high" });
    assert.equal(r.code, 0);
    assert.match(r.logs, /::warning/);
  }
});

test("retries a blip and stops at the timeout", async () => {
  assert.equal((await go([new Error("reset"), [502, {}], queued, [200, done()]])).code, 0);
  const slow = await go([queued, [200, { status: "queued" }]], { timeout: "60" });
  assert.equal(slow.code, 0);
  assert.match(slow.logs, /No result after 60 seconds/);
  assert.ok(slow.calls.length < 10);
});

test("a public repository gets counts, not the names of the problems", async () => {
  const result = [200, done({ newFindings: [blocker("critical")], gate: { status: "failed", blockers: [blocker("critical")] } })];
  const open = await go([queued, result], { "fail-on": "high" }, false);
  assert.doesNotMatch(open.files.sum + open.logs, /critical thing/);
  assert.match(open.files.sum, /1 new problem/);
  assert.match((await go([queued, result], {}, true)).files.sum, /critical thing/);
  assert.equal(isPublic({}, () => { throw new Error("no file"); }), true);
});

test("server text can't add commands or markup", () => {
  assert.equal(command("a\n::error::b"), "a%0A::error::b");
  assert.doesNotMatch(markdown("<img src=x> [a](b)\n# c"), /[<>[\]\n]/);
  assert.doesNotMatch(summary(done({ host: "<script>" }), { hide: false, failOn: "none" }), /<script>/);
  assert.deepEqual(failures(done(), "high"), []);
});
