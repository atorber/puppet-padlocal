import assert from "node:assert/strict";
import { test } from "node:test";
import { bootstrapAgent, AgentBootstrapError } from "../../src/agent/bootstrap.js";
import type { BootstrapDependencies, BootstrapRequest, BootstrapResponse, BootstrapScan, CliInvocation, CliResult } from "../../src/agent/bootstrap.js";

function response(value: unknown, status = 200, contentType = "application/json"): BootstrapResponse {
  return {
    arrayBuffer: async() => new Uint8Array([ 137, 80, 78, 71 ]).buffer,
    headers: { get: () => contentType },
    json: async() => value,
    ok: status >= 200 && status < 300,
    status,
  };
}

function fixture(handler: (path: string, init: BootstrapRequest) => BootstrapResponse | Promise<BootstrapResponse>) {
  const calls: { init: BootstrapRequest; path: string }[] = [];
  const notes: string[] = [];
  const starts: { args: string[]; binary: string }[] = [];
  const stops: { args: string[]; binary: string }[] = [];
  const reads: string[] = [];
  const deps: BootstrapDependencies = {
    decodeQr: async() => "weixin://synthetic-qr",
    env: {},
    fetch: async(url, init) => {
      const resolved = new URL(url);
      const path = resolved.pathname + resolved.search;
      calls.push({ init, path });
      if (path.endsWith("/events?newest=true&limit=1")) return response({ items: [], nextCursor: "42" });
      return handler(path, init);
    },
    home: "/test/home",
    notify: message => { notes.push(message); },
    readToken: async path => { reads.push(path); return "file-token\n"; },
    resolveBinary: async() => "/test/wx",
    runCli: async() => { throw new Error("Unexpected CLI invocation"); },
    startDaemon: async(binary, args) => { starts.push({ args, binary }); },
    stopDaemon: async(binary, args) => { stops.push({ args, binary }); },
  };
  return { calls, deps, notes, reads, starts, stops };
}

const authenticated = { authenticated: true, connection: "online", id: "first", ownUsername: "wxid_synthetic" };
const disconnectedAccount = { authenticated: true, connection: "disconnected", id: "first", ownUsername: "wxid_synthetic" };
const success = { accountId: "first", id: "op", result: {}, state: "succeeded" };
function connectedWith(initialAccount: typeof authenticated): (path: string) => BootstrapResponse {
  return path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ initialAccount, { ...authenticated, id: "second" } ] });
    if (path.endsWith("/connect")) return response(success);
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  };
}
const connected = connectedWith(authenticated);
const disconnected = connectedWith(disconnectedAccount);

void test("online authenticated account attaches without calling connect and token options take priority", async() => {
  const f = fixture(connected);
  f.deps.env["WECHATY_PUPPET_PADLOCAL_TOKEN"] = "env-token";
  const result = await bootstrapAgent({ token: "option-token" }, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(result.account.ownUsername, "wxid_synthetic");
  assert.equal(result.baseUrl, "http://localhost:6174");
  assert.equal(result.token, "option-token");
  assert.equal(result.eventCursor, "42");
  assert.equal(f.calls.filter(call => call.path.endsWith("/connect")).length, 0);
  assert.equal(f.reads.length, 0);
  assert.equal(f.starts.length, 0);
  assert.equal(f.calls[1]?.init.headers?.["Authorization"], "Bearer option-token");
});

void test("disconnected authenticated account retries connect on 409 and stops once online", async() => {
  let connects = 0;
  let accountReads = 0;
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ disconnectedAccount ] });
    if (path.endsWith("/connect")) {
      connects++;
      return response({ error: { code: "operation_in_progress", message: "busy" } }, 409);
    }
    if (path === "/v1/accounts/first") {
      accountReads++;
      return response(accountReads >= 2 ? authenticated : disconnectedAccount);
    }
    throw new Error(`Unexpected test route: ${path}`);
  });
  const result = await bootstrapAgent({ pollIntervalMs: 1, timeoutMs: 10_000 }, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(connects, 2);
  assert.ok(f.calls.findIndex(call => call.path.includes("/events?")) < f.calls.findIndex(call => call.path.endsWith("/connect")));
});

void test("reconnecting account waits until online without calling connect", async() => {
  let reads = 0;
  const reconnecting = { ...authenticated, connection: "reconnecting" };
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ reconnecting ] });
    if (path === "/v1/accounts/first") {
      reads++;
      return response(reads >= 2 ? authenticated : reconnecting);
    }
    throw new Error(`Unexpected test route: ${path}`);
  });
  const result = await bootstrapAgent({ pollIntervalMs: 1, timeoutMs: 10_000 }, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(reads, 3);
  assert.equal(f.calls.filter(call => call.path.endsWith("/connect")).length, 0);
});

void test("environment and XDG token-file defaults", async() => {
  const f = fixture(connected);
  f.deps.env["WECHATY_PUPPET_PADLOCAL_TOKEN"] = "env-token";
  assert.equal((await bootstrapAgent({}, {}, undefined, f.deps)).token, "env-token");
  delete f.deps.env["WECHATY_PUPPET_PADLOCAL_TOKEN"];
  f.deps.env["XDG_DATA_HOME"] = "/test/xdg";
  assert.equal((await bootstrapAgent({}, {}, undefined, f.deps)).token, "file-token");
  assert.deepEqual(f.reads, [ "/test/xdg/agent-wechat/api-token" ]);
});

void test("unavailable local daemon is started with scoped data directory and listener", async() => {
  let probes = 0;
  const f = fixture(path => path === "/health" && probes++ === 0 ? response({}, 503) : connected(path));
  await bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, undefined, f.deps);
  assert.deepEqual(f.starts, [ { args: [ "--data-dir", "/test/data", "--listen", "127.0.0.1:7000", "daemon", "start" ], binary: "/test/wx" } ]);
  assert.ok(f.starts.every(start => !start.args.some(arg => arg.includes("token"))));
});

void test("remote unavailable daemon never installs or starts locally", async() => {
  const f = fixture(() => response({}, 503));
  f.deps.resolveBinary = async() => { throw new Error("Must not resolve"); };
  await assert.rejects(bootstrapAgent({ endpoint: "https://daemon.example" }, {}, undefined, f.deps), { code: "daemon_unavailable" });
  assert.equal(f.starts.length, 0);
});

void test("default localhost listener is normalized to a native SocketAddr", async() => {
  let probes = 0;
  const f = fixture(path => path === "/health" && probes++ === 0 ? response({}, 503) : connected(path));
  await bootstrapAgent({}, {}, undefined, f.deps);
  assert.equal(f.starts[0]?.args[3], "127.0.0.1:6174");
});

void test("creates selected account and tracks QR generations, approval and success", async() => {
  let polls = 0;
  const scans: BootstrapScan[] = [];
  const f = fixture((path, init) => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts" && init.method === "GET") return response({ items: [] });
    if (path === "/v1/accounts" && init.method === "POST") {
      assert.deepEqual(JSON.parse(init.body!), { id: "first" });
      return response({ authenticated: false, id: "first" }, 201);
    }
    if (path.endsWith("/auth/login")) return response({ ...success, result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" });
    if (path.includes("/qr?")) return response({}, 200, "image/png");
    if (path.endsWith("/account-operations/op")) {
      polls++;
      return response(polls === 3 ? success : { ...success, result: { qrAvailable: true, qrGeneration: 2 }, state: polls === 2 ? "awaiting_approval" : "awaiting_scan" });
    }
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  await bootstrapAgent({ accountId: "first", login: "http", pollIntervalMs: 1 }, { onScan: scan => { scans.push(scan); } }, undefined, f.deps);
  assert.deepEqual(scans.map(({ generation, status }) => [ generation, status ]), [ [ 1, "waiting" ], [ 2, "waiting" ], [ 2, "scanned" ], [ 2, "confirmed" ] ]);
  assert.deepEqual(f.calls.filter(call => call.path.includes("/qr?")).map(call => call.path.split("?")[1]), [ "generation=1", "generation=2" ]);
});

void test("QR superseded response is retried via current operation rather than emitted", async() => {
  const f = fixture((path, init) => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.endsWith("/auth/login")) return response({ ...success, result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" });
    if (path.includes("/qr?")) return response({}, 409);
    if (path.endsWith("/account-operations/op")) return response(success);
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  let scans = 0;
  await bootstrapAgent({ login: "http", pollIntervalMs: 1 }, { onScan: () => { scans++; } }, undefined, f.deps);
  assert.equal(scans, 0);
  // Pre-existing daemon was not started by us and must never be stopped.
  assert.equal(f.stops.length, 0);
});

void test("failed connection does not claim authentication or leak server error payloads", async() => {
  const f = fixture(path => path.endsWith("/connect") ? response({ ...success, result: { secret: "private-value" }, state: "failed" }) : disconnected(path));
  await assert.rejects(bootstrapAgent({}, {}, undefined, f.deps), error => {
    assert.ok(error instanceof AgentBootstrapError);
    assert.equal(error.code, "operation_failed");
    assert.ok(!error.message.includes("private-value"));
    return true;
  });
});

void test("saved authentication requiring login falls back once to QR login", async() => {
  const f = fixture(path => {
    if (path.endsWith("/connect")) return response({ ...success, state: "needs_login" });
    if (path.endsWith("/auth/login")) return response(success);
    return disconnected(path);
  });
  await bootstrapAgent({ login: "http" }, {}, undefined, f.deps);
  assert.equal(f.calls.filter(call => call.path.endsWith("/auth/login")).length, 1);
  assert.equal(f.calls.filter(call => call.path.includes("/events?")).length, 1);
});

void test("expired QR operation reports retryable operation_expired", async() => {
  const f = fixture(path => path.endsWith("/connect") ? response({ ...success, state: "expired" }) : disconnected(path));
  await assert.rejects(bootstrapAgent({}, {}, undefined, f.deps), { code: "operation_expired" });
});

void test("http login immediately fails on approval_required and challenge_required", async() => {
  for (const state of [ "approval_required", "challenge_required" ] as const) {
    let logins = 0;
    const f = fixture(path => {
      if (path === "/health") return response({ status: "ok" });
      if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
      if (path.endsWith("/auth/login")) {
        logins++;
        return response({ ...success, id: "login-1", state });
      }
      throw new Error(`Unexpected test route: ${path}`);
    });
    await assert.rejects(bootstrapAgent({ login: "http", pollIntervalMs: 1, timeoutMs: 5_000 }, {}, undefined, f.deps), { code: `operation_${state}` });
    assert.equal(logins, 1);
  }
});

void test("endpoint path prefix is preserved and non-integer intervals or traversal are rejected", async() => {
  const f = fixture(path => {
    if (path === "/prefix/health") return response({ status: "ok" });
    if (path === "/prefix/v1/accounts") return response({ items: [ authenticated ] });
    if (path === "/prefix/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  const result = await bootstrapAgent({ endpoint: "https://daemon.example/prefix/" }, {}, undefined, f.deps);
  assert.equal(result.baseUrl, "https://daemon.example/prefix");
  await assert.rejects(bootstrapAgent({ endpoint: "https://daemon.example/prefix/../other" }, {}, undefined, f.deps), { code: "invalid_endpoint" });
  await assert.rejects(bootstrapAgent({ endpoint: "https://daemon.example/%2e%2e/other" }, {}, undefined, f.deps), { code: "invalid_endpoint" });
  await assert.rejects(bootstrapAgent({ timeoutMs: 100.5 }, {}, undefined, f.deps), { code: "invalid_options" });
  await assert.rejects(bootstrapAgent({ pollIntervalMs: 1.5 }, {}, undefined, f.deps), { code: "invalid_options" });
});

void test("abort and timeout bound even an injected fetch that ignores cancellation", async() => {
  const f = fixture(() => new Promise<BootstrapResponse>(() => {}));
  const controller = new AbortController();
  const pending = bootstrapAgent({}, {}, controller.signal, f.deps);
  controller.abort();
  await assert.rejects(pending, { code: "aborted" });
  await assert.rejects(bootstrapAgent({ timeoutMs: 10 }, {}, undefined, f.deps), { code: "timeout" });
});

void test("rejects credentials in endpoint and empty explicit token", async() => {
  const f = fixture(connected);
  await assert.rejects(bootstrapAgent({ endpoint: "https://secret@example.com" }, {}, undefined, f.deps), { code: "invalid_endpoint" });
  await assert.rejects(bootstrapAgent({ token: "" }, {}, undefined, f.deps), { code: "token_missing" });
});

const started = JSON.stringify({ accountId: "first", id: "op-1", state: "awaiting_scan" });

void test("local daemon signs in through wx auth login and attaches to the same operation", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ ...success, id: "op-1" });
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  const cli: CliInvocation[] = [];
  f.deps.runCli = async invocation => {
    cli.push(invocation);
    return invocation.args.includes("--detach")
      ? { code: 0, stderr: "", stdout: started }
      : { code: 0, stderr: "", stdout: "QR code" };
  };
  const result = await bootstrapAgent({ dataDir: "/test/data", timeoutMs: 120_000 }, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(cli.length, 2);
  const [ detached, attached ] = cli;
  assert.ok(detached && attached);
  assert.deepEqual(detached.args.slice(0, 6), [ "--json", "--server", "http://localhost:6174", "--data-dir", "/test/data", "--account" ]);
  assert.equal(detached.output, "capture");
  assert.equal(attached.output, "inherit");
  const key = detached.args[detached.args.indexOf("--idempotency-key") + 1];
  assert.ok(key && key.length > 0);
  assert.ok(attached.args.includes(key));
  assert.ok(!attached.args.includes("--detach") && !attached.args.includes("--json"));
  const seconds = Number(attached.args[attached.args.indexOf("--timeout") + 1]);
  assert.ok(seconds >= 30 && seconds <= 900);
  assert.deepEqual(attached.env, { AGENT_WECHAT_TOKEN: "file-token" });
  assert.ok(cli.every(invocation => !invocation.args.some(arg => arg.includes("file-token"))));
  assert.equal(f.calls.filter(call => call.path.endsWith("/auth/login")).length, 0);
});

void test("an aborted bootstrap cancels the CLI login it started", async() => {
  const f = fixture((path, init) => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1" && init.method === "DELETE") return response({});
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ accountId: "first", id: "op-1", state: "awaiting_scan" });
    throw new Error(`Unexpected test route: ${path}`);
  });
  let attached = false;
  f.deps.runCli = async invocation => {
    if (invocation.args.includes("--detach")) return { code: 0, stderr: "", stdout: started };
    attached = true;
    return new Promise<CliResult>(() => {});
  };
  const controller = new AbortController();
  const pending = bootstrapAgent({}, {}, controller.signal, f.deps);
  // Abort the way Wechaty stops a starting puppet, once the CLI is attached and waiting.
  await until(() => attached);
  controller.abort();
  await assert.rejects(pending, { code: "aborted" });
  assert.equal(f.calls.filter(call => call.init.method === "DELETE" && call.path.endsWith("/account-operations/op-1")).length, 1);
});

void test("a login already in progress is reported with a cancellation hint", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    throw new Error(`Unexpected test route: ${path}`);
  });
  f.deps.runCli = async() => ({ code: 9, stderr: JSON.stringify({ error: { code: "operation_in_progress", message: "operation_in_progress" } }), stdout: "" });
  await assert.rejects(bootstrapAgent({}, {}, undefined, f.deps), error => {
    assert.ok(error instanceof AgentBootstrapError);
    assert.equal(error.code, "cli_login_failed");
    assert.equal(error.daemonCode, "operation_in_progress");
    assert.match(error.message, /wx auth cancel/);
    return true;
  });
});

void test("a CLI login that ends without success fails without a second attempt", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ ...success, id: "op-1", state: "needs_review" });
    throw new Error(`Unexpected test route: ${path}`);
  });
  let runs = 0;
  f.deps.runCli = async invocation => {
    runs++;
    return invocation.args.includes("--detach")
      ? { code: 0, stderr: "", stdout: started }
      : { code: 8, stderr: "", stdout: "" };
  };
  await assert.rejects(bootstrapAgent({}, {}, undefined, f.deps), { code: "operation_needs_review" });
  assert.equal(runs, 2);
  assert.equal(f.calls.filter(call => call.init.method === "DELETE").length, 0);
});

void test("auto mode falls back to the HTTP login when the CLI cannot run", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.endsWith("/auth/login")) return response(success);
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  let runs = 0;
  f.deps.runCli = async() => { runs++; throw new AgentBootstrapError("cli_unavailable", "Could not run the agent-wechat CLI"); };
  const scans: BootstrapScan[] = [];
  const result = await bootstrapAgent({}, { onScan: scan => { scans.push(scan); } }, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(runs, 1);
  assert.equal(f.calls.filter(call => call.path.endsWith("/auth/login")).length, 1);
  assert.deepEqual(scans, []);
});

void test("a saved account that needs login signs in through the CLI", async() => {
  const f = fixture(path => {
    if (path.endsWith("/connect")) return response({ ...success, state: "needs_login" });
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ ...success, id: "op-1" });
    return disconnected(path);
  });
  let runs = 0;
  f.deps.runCli = async invocation => {
    runs++;
    return invocation.args.includes("--detach")
      ? { code: 0, stderr: "", stdout: started }
      : { code: 0, stderr: "", stdout: "" };
  };
  await bootstrapAgent({}, {}, undefined, f.deps);
  assert.equal(runs, 2);
  assert.equal(f.calls.filter(call => call.path.endsWith("/auth/login")).length, 0);
});

void test("CLI login snaps default 300s window timeout down to 240s", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ ...success, id: "op-1" });
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  const cli: CliInvocation[] = [];
  f.deps.runCli = async invocation => {
    cli.push(invocation);
    return invocation.args.includes("--detach")
      ? { code: 0, stderr: "", stdout: started }
      : { code: 0, stderr: "", stdout: "" };
  };
  await bootstrapAgent({ timeoutMs: 300_000 }, {}, undefined, f.deps);
  const timeoutArg = cli[0]?.args[cli[0].args.indexOf("--timeout") + 1];
  assert.equal(timeoutArg, "240");
});

void test("a remote endpoint never runs the local CLI", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.endsWith("/auth/login")) return response(success);
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  let runs = 0;
  f.deps.runCli = async() => { runs++; throw new Error("Must not run"); };
  await bootstrapAgent({ endpoint: "https://daemon.example" }, {}, undefined, f.deps);
  assert.equal(runs, 0);
});

void test("a rejected CLI login requests a new QR code in a fresh attempt", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ ...success, id: "op-1", state: "rejected" });
    if (path === "/v1/accounts/first/account-operations/op-2") return response({ ...success, id: "op-2" });
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  let attempt = 0;
  f.deps.runCli = async invocation => {
    if (invocation.args.includes("--detach")) {
      attempt++;
      return { code: 0, stderr: "", stdout: JSON.stringify({ accountId: "first", id: `op-${attempt}`, state: "awaiting_scan" }) };
    }
    return { code: attempt === 1 ? 9 : 0, stderr: "", stdout: "" };
  };
  const result = await bootstrapAgent({}, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(attempt, 2);
  const keys = f.calls.length;
  assert.ok(keys > 0);
  assert.deepEqual(f.notes.map(note => note.includes("attempt 2")), [ true ]);
});

void test("a rejected HTTP login requests a new QR code and keeps scan generations", async() => {
  let logins = 0;
  const scans: BootstrapScan[] = [];
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.endsWith("/auth/login")) {
      logins++;
      return response({ ...success, id: `login-${logins}`, result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" });
    }
    if (path.includes("/qr?")) return response({}, 200, "image/png");
    if (path.endsWith("/account-operations/login-1")) return response({ ...success, id: "login-1", state: "rejected" });
    if (path.endsWith("/account-operations/login-2")) return response({ ...success, id: "login-2" });
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  await bootstrapAgent({ login: "http", pollIntervalMs: 1, timeoutMs: 100_000 }, { onScan: scan => { scans.push(scan); } }, undefined, f.deps);
  assert.equal(logins, 2);
  assert.deepEqual(scans.map(({ status }) => status), [ "waiting", "cancelled", "waiting", "confirmed" ]);
  assert.equal(f.notes.length, 1);
});

void test("login timeouts keep requesting a new QR code until sign-in succeeds", async() => {
  let attempts = 0;
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.includes("/account-operations/op-")) return response({ accountId: "first", id: `op-${attempts}`, state: attempts > 12 ? "succeeded" : "awaiting_scan" });
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  f.deps.runCli = async invocation => {
    if (invocation.args.includes("--detach")) {
      attempts++;
      return { code: 0, stderr: "", stdout: JSON.stringify({ accountId: "first", id: `op-${attempts}`, state: "awaiting_scan" }) };
    }
    return { code: attempts > 12 ? 0 : 7, stderr: "", stdout: "" };
  };
  const result = await bootstrapAgent({ pollIntervalMs: 1, timeoutMs: 100_000 }, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(attempts, 13);
  assert.equal(f.notes.length, 12);
  assert.ok(f.notes.at(-1)?.includes("attempt 13"));
  assert.ok(f.notes.every(note => !note.includes(" of ")));
});

void test("a CLI retry waits while the daemon is still releasing the timed-out login", async() => {
  let starts = 0;
  let attaches = 0;
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.includes("/account-operations/op-")) {
      const id = path.slice(path.lastIndexOf("/") + 1);
      return response({ accountId: "first", id, state: id === "op-4" ? "succeeded" : "awaiting_scan" });
    }
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  f.deps.runCli = async invocation => {
    if (invocation.args.includes("--detach")) {
      starts++;
      if (starts === 2 || starts === 3) {
        return { code: 9, stderr: JSON.stringify({ error: { code: "operation_in_progress", message: "operation_in_progress" } }), stdout: "" };
      }
      return { code: 0, stderr: "", stdout: JSON.stringify({ accountId: "first", id: `op-${starts}`, state: "awaiting_scan" }) };
    }
    attaches++;
    return { code: attaches === 1 ? 7 : 0, stderr: "", stdout: "" };
  };
  const result = await bootstrapAgent({ pollIntervalMs: 1, timeoutMs: 100_000 }, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(starts, 4);
  assert.equal(attaches, 2);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0] ?? "", /attempt 2/);
});

void test("an HTTP retry waits while the daemon is still releasing the timed-out login", async() => {
  let logins = 0;
  const scans: BootstrapScan[] = [];
  const f = fixture((path, init) => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.endsWith("/auth/login")) {
      logins++;
      if (logins === 2 || logins === 3) {
        return response({ error: { code: "operation_in_progress", message: "operation_in_progress" } }, 409);
      }
      return response({ ...success, id: `login-${logins}`, result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" });
    }
    if (path.includes("/qr?")) return response({}, 200, "image/png");
    if (path === "/v1/accounts/first/account-operations/login-1" && init.method === "DELETE") return response({});
    if (path.endsWith("/account-operations/login-1")) return response({ accountId: "first", id: "login-1", state: "awaiting_scan" });
    if (path === "/v1/accounts/first/account-operations/login-4") return response({ ...success, id: "login-4" });
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  const result = await bootstrapAgent({ login: "http", pollIntervalMs: 2, timeoutMs: 50 }, { onScan: scan => { scans.push(scan); } }, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(logins, 4);
  assert.deepEqual(scans.map(({ status }) => status), [ "waiting", "timeout", "waiting", "confirmed" ]);
});

void test("every new login attempt gets a fresh wait window", async() => {
  let attempts = 0;
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.includes("/account-operations/op-")) return response({ accountId: "first", id: `op-${attempts}`, state: attempts > 4 ? "succeeded" : "expired" });
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  f.deps.runCli = async invocation => {
    if (invocation.args.includes("--detach")) {
      attempts++;
      // Four attempts of 300 ms outlast the one-second window unless each attempt resets it.
      await new Promise(resolve => setTimeout(resolve, 300));
      return { code: 0, stderr: "", stdout: JSON.stringify({ accountId: "first", id: `op-${attempts}`, state: "awaiting_scan" }) };
    }
    return { code: 9, stderr: "", stdout: "" };
  };
  const result = await bootstrapAgent({ timeoutMs: 1_000 }, {}, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(attempts, 5);
});

/** Wait for a condition the watcher reaches on its own, without ever waiting on the bootstrap itself. */
async function until(condition: () => boolean): Promise<void> {
  for (let tick = 0; tick < 400 && !condition(); tick++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(condition(), "The CLI was not attached long enough for the watcher to report");
}

void test("a CLI login reports its QR code as scan events and keeps the CLI's own display silent", async() => {
  let polls = 0;
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1") {
      return response(polls++ === 0
        ? { accountId: "first", id: "op-1", result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_approval" }
        : { ...success, id: "op-1" });
    }
    if (path === "/v1/accounts/first/account-operations/op-1/qr?generation=1") return response({}, 200, "image/png");
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  const cli: CliInvocation[] = [];
  const scans: BootstrapScan[] = [];
  f.deps.runCli = async invocation => {
    cli.push(invocation);
    if (invocation.args.includes("--detach")) {
      return { code: 0, stderr: "", stdout: JSON.stringify({ accountId: "first", id: "op-1", result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" }) };
    }
    await until(() => scans.some(scan => scan.status === "scanned"));
    return { code: 0, stderr: "", stdout: "QR code" };
  };
  const result = await bootstrapAgent({ pollIntervalMs: 1, timeoutMs: 100_000 }, { onScan: scan => { scans.push(scan); } }, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.deepEqual(scans, [
    { generation: 1, qrcode: "weixin://synthetic-qr", status: "waiting" },
    { generation: 1, qrcode: "weixin://synthetic-qr", status: "scanned" },
    { generation: 1, qrcode: "weixin://synthetic-qr", status: "confirmed" },
  ]);
  assert.equal(cli[1]?.output, "capture");
  assert.equal(f.calls.filter(call => call.path.includes("/qr?")).length, 1);
});

void test("a rejected CLI login reports the dead QR code before requesting a new one", async() => {
  const f = fixture(path => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ ...success, id: "op-1", state: "rejected" });
    if (path === "/v1/accounts/first/account-operations/op-2") return response({ ...success, id: "op-2" });
    if (path.includes("/qr?generation=1")) return response({}, 200, "image/png");
    if (path === "/v1/accounts/first") return response(authenticated);
    throw new Error(`Unexpected test route: ${path}`);
  });
  const scans: BootstrapScan[] = [];
  let attempt = 0;
  f.deps.runCli = async invocation => {
    if (invocation.args.includes("--detach")) {
      attempt++;
      return { code: 0, stderr: "", stdout: JSON.stringify({ accountId: "first", id: `op-${attempt}`, result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" }) };
    }
    await until(() => scans.filter(scan => scan.status === "waiting").length === attempt);
    return { code: attempt === 1 ? 9 : 0, stderr: "", stdout: "" };
  };
  const result = await bootstrapAgent({ pollIntervalMs: 1, timeoutMs: 100_000 }, { onScan: scan => { scans.push(scan); } }, undefined, f.deps);
  assert.equal(result.accountId, "first");
  assert.equal(attempt, 2);
  assert.deepEqual(scans.map(({ status }) => status), [ "waiting", "cancelled", "waiting", "confirmed" ]);
  assert.deepEqual(f.notes.map(note => note.includes("attempt 2")), [ true ]);
});

void test("a QR code that cannot be decoded ends the CLI attempt", async() => {
  const f = fixture((path, init) => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1" && init.method === "DELETE") return response({});
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ accountId: "first", id: "op-1", result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" });
    if (path === "/v1/accounts/first/account-operations/op-1/qr?generation=1") return response({}, 200, "image/png");
    throw new Error(`Unexpected test route: ${path}`);
  });
  f.deps.decodeQr = async() => { throw new AgentBootstrapError("invalid_qr", "Could not decode the login QR image"); };
  let attached: AbortSignal | undefined;
  f.deps.runCli = async invocation => {
    if (invocation.args.includes("--detach")) return { code: 0, stderr: "", stdout: started };
    attached = invocation.signal;
    return new Promise<CliResult>((_resolve, reject) => {
      invocation.signal.addEventListener("abort", () => reject(new AgentBootstrapError("aborted", "agent-wechat bootstrap was aborted")), { once: true });
    });
  };
  await assert.rejects(bootstrapAgent({ pollIntervalMs: 1, timeoutMs: 100_000 }, { onScan: () => {} }, undefined, f.deps), { code: "invalid_qr" });
  assert.equal(attached?.aborted, true);
  assert.equal(f.calls.filter(call => call.init.method === "DELETE" && call.path.endsWith("/account-operations/op-1")).length, 1);
});

void test("an aborted bootstrap cancels a watched CLI login without reporting a dead QR code", async() => {
  const f = fixture((path, init) => {
    if (path === "/health") return response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path === "/v1/accounts/first/account-operations/op-1" && init.method === "DELETE") return response({});
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ accountId: "first", id: "op-1", state: "awaiting_scan" });
    if (path === "/v1/accounts/first/account-operations/op-1/qr?generation=1") return response({}, 200, "image/png");
    throw new Error(`Unexpected test route: ${path}`);
  });
  f.deps.runCli = async invocation => invocation.args.includes("--detach")
    ? { code: 0, stderr: "", stdout: JSON.stringify({ accountId: "first", id: "op-1", result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" }) }
    : new Promise<CliResult>(() => {});
  const scans: BootstrapScan[] = [];
  const controller = new AbortController();
  const pending = bootstrapAgent({ pollIntervalMs: 5 }, { onScan: scan => { scans.push(scan); } }, controller.signal, f.deps);
  await until(() => scans.length > 0);
  controller.abort();
  await assert.rejects(pending, { code: "aborted" });
  // The code was only reported as waiting; stopping the program is not the code expiring.
  assert.deepEqual(scans.map(({ status }) => status), [ "waiting" ]);
  assert.equal(f.calls.filter(call => call.init.method === "DELETE" && call.path.endsWith("/account-operations/op-1")).length, 1);
  assert.equal(f.stops.length, 0);
});

void test("pre-existing running daemon reports startedDaemon false without a stop handle", async() => {
  const f = fixture(connected);
  const result = await bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, undefined, f.deps);
  assert.equal(result.startedDaemon, false);
  assert.equal(result.stopDaemon, undefined);
  assert.equal(f.starts.length, 0);
  assert.equal(f.stops.length, 0);
});

void test("auto-started local daemon returns an idempotent stop handle with matching listen args", async() => {
  let probes = 0;
  const f = fixture(path => path === "/health" && probes++ === 0 ? response({}, 503) : connected(path));
  const result = await bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, undefined, f.deps);
  assert.equal(result.startedDaemon, true);
  assert.ok(result.stopDaemon);
  assert.equal(f.stops.length, 0);
  await Promise.all([ result.stopDaemon(), result.stopDaemon() ]);
  await result.stopDaemon();
  assert.deepEqual(f.stops, [
    { args: [ "--data-dir", "/test/data", "--listen", "127.0.0.1:7000", "daemon", "stop", "--timeout", "8" ], binary: "/test/wx" },
  ]);
});

void test("failure after auto-starting the daemon stops it and preserves the original error", async() => {
  let probes = 0;
  const tokenMissing = fixture(path => path === "/health" && probes++ === 0 ? response({}, 503) : response({ status: "ok" }));
  tokenMissing.deps.readToken = async() => { throw new Error("missing"); };
  await assert.rejects(bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, undefined, tokenMissing.deps), { code: "token_missing" });
  assert.deepEqual(tokenMissing.stops, [
    { args: [ "--data-dir", "/test/data", "--listen", "127.0.0.1:7000", "daemon", "stop", "--timeout", "8" ], binary: "/test/wx" },
  ]);

  let authProbes = 0;
  const notAuthenticated = fixture(path => {
    if (path === "/health") return authProbes++ === 0 ? response({}, 503) : response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ authenticated ] });
    if (path === "/v1/accounts/first") return response({ authenticated: false, id: "first" });
    throw new Error(`Unexpected test route: ${path}`);
  });
  await assert.rejects(bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, undefined, notAuthenticated.deps), { code: "not_authenticated" });
  assert.equal(notAuthenticated.stops.length, 1);
});

void test("aborting during QR login cancels the operation before stopping an auto-started daemon", async() => {
  let probes = 0;
  const events: string[] = [];
  const f = fixture((path, init) => {
    if (path === "/health") return probes++ === 0 ? response({}, 503) : response({ status: "ok" });
    if (path === "/v1/accounts") return response({ items: [ { id: "first" } ] });
    if (path.endsWith("/auth/login")) return response({ ...success, id: "op-1", result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" });
    if (path.includes("/qr?")) return response({}, 200, "image/png");
    if (path === "/v1/accounts/first/account-operations/op-1" && init.method === "DELETE") {
      events.push("cancel");
      return response({});
    }
    if (path === "/v1/accounts/first/account-operations/op-1") return response({ ...success, id: "op-1", result: { qrAvailable: true, qrGeneration: 1 }, state: "awaiting_scan" });
    throw new Error(`Unexpected test route: ${path}`);
  });
  f.deps.stopDaemon = async(binary, args) => {
    events.push("stop");
    f.stops.push({ args, binary });
  };
  const scans: BootstrapScan[] = [];
  const controller = new AbortController();
  const pending = bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000", login: "http", pollIntervalMs: 5 }, { onScan: scan => { scans.push(scan); } }, controller.signal, f.deps);
  await until(() => scans.length > 0);
  controller.abort();
  await assert.rejects(pending, { code: "aborted" });
  assert.deepEqual(events, [ "cancel", "stop" ]);
});

void test("startDaemon failure skips stopDaemon unless bootstrap was aborted while starting", async() => {
  const f1 = fixture(() => response({}, 503));
  f1.deps.startDaemon = async() => { throw new AgentBootstrapError("daemon_start_failed", "failed"); };
  await assert.rejects(bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, undefined, f1.deps), { code: "daemon_start_failed" });
  assert.equal(f1.stops.length, 0);

  const f2 = fixture(() => response({}, 503));
  const controller = new AbortController();
  f2.deps.startDaemon = async(_binary, _args, signal) => new Promise<void>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new AgentBootstrapError("aborted", "aborted")), { once: true });
    controller.abort();
  });
  await assert.rejects(bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, controller.signal, f2.deps), { code: "aborted" });
  assert.equal(f2.stops.length, 1);
});

void test("stopDaemon error during failed bootstrap notifies without masking the original error", async() => {
  let probes = 0;
  const f = fixture(path => path === "/health" && probes++ === 0 ? response({}, 503) : response({ status: "ok" }));
  f.deps.readToken = async() => { throw new Error("missing"); };
  f.deps.stopDaemon = async() => { throw new AgentBootstrapError("daemon_stop_failed", "stop boom"); };
  await assert.rejects(bootstrapAgent({ dataDir: "/test/data", endpoint: "http://127.0.0.1:7000" }, {}, undefined, f.deps), { code: "token_missing" });
  assert.equal(f.notes.length, 1);
  assert.ok(f.notes[0]?.includes("stop boom"));
});
