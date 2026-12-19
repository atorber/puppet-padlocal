import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BootstrapAccount {
  id: string
  authenticated?: boolean
  ownUsername?: string | null
  connection?: string
  alias?: string | null
}

export type BootstrapScanStatus = "waiting" | "scanned" | "confirmed" | "timeout" | "cancelled"
export interface BootstrapScan {
  qrcode: string
  status: BootstrapScanStatus
  generation: number
}
export interface AgentBootstrapCallbacks {
  onScan?: (scan: BootstrapScan) => void | Promise<void>
}
/** How an unauthenticated account signs in. */
export type AgentLoginMode = "auto" | "cli" | "http"
export interface AgentBootstrapOptions {
  /** HTTP daemon URL. Local startup is permitted only for loopback HTTP URLs. */
  endpoint?: string
  baseUrl?: string
  token?: string
  dataDir?: string
  accountId?: string
  timeoutMs?: number
  pollIntervalMs?: number
  /** Disable installing/starting a missing local daemon. */
  autoStart?: boolean
  /**
   * How an unauthenticated account signs in. "auto" (default) runs `wx auth login` for a local
   * daemon and uses the HTTP login for any other endpoint; "cli" always runs the CLI; "http"
   * never runs it. Either way every QR code is reported as a `scan` event.
   */
  login?: AgentLoginMode
}
export interface AgentBootstrapResult {
  baseUrl: string
  token: string
  dataDir: string
  accountId: string
  account: BootstrapAccount
  /** Event log position captured before connect/login, so startup messages can be replayed. */
  eventCursor: string
  /** True when this bootstrap auto-started the local daemon. */
  startedDaemon: boolean
  /** Idempotent shutdown handle for a daemon auto-started by this bootstrap. */
  stopDaemon?: () => Promise<void>
}
interface BootstrapOperation {
  id: string
  accountId: string
  state: string
  result?: { qrGeneration?: number; qrAvailable?: boolean }
}
/** Small HTTP surface, allowing tests to run without any real network access. */
export interface BootstrapResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
  arrayBuffer(): Promise<ArrayBuffer>
}
export interface BootstrapRequest {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal: AbortSignal
  redirect: "error"
}
export interface CliInvocation {
  binary: string
  args: string[]
  /** Extra environment for the CLI process. The API token is passed here, never on the command line. */
  env: Record<string, string>
  signal: AbortSignal
  /** "capture" collects stdout/stderr; "inherit" streams the CLI's own QR code and prompts to the parent. */
  output: "capture" | "inherit"
}
export interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}
export interface BootstrapDependencies {
  fetch(url: string, init: BootstrapRequest): Promise<BootstrapResponse>
  readToken(path: string): Promise<string>
  resolveBinary(signal: AbortSignal): Promise<string>
  startDaemon(binary: string, args: string[], signal: AbortSignal): Promise<void>
  stopDaemon(binary: string, args: string[], signal: AbortSignal): Promise<void>
  runCli(invocation: CliInvocation): Promise<CliResult>
  decodeQr(png: Uint8Array): Promise<string>
  /** Report progress that has no other channel, such as a login attempt being replaced. */
  notify(message: string): void
  env: Record<string, string | undefined>
  home: string
}

export class AgentBootstrapError extends Error {

  constructor(public readonly code: string, message: string, public readonly daemonCode?: string) {
    super(message);
    this.name = "AgentBootstrapError";
  }

}

const LOGIN_MODES: AgentLoginMode[] = [ "auto", "cli", "http" ];
const OPERATION_FAILURES = [ "failed", "cancelled", "expired", "needs_review", "needs_login", "rejected" ];
const LOGIN_TERMINAL_FAILURES = [ ...OPERATION_FAILURES, "approval_required", "challenge_required" ];
/** States in which the daemon has finished a login attempt and will not change it any more. */
const LOGIN_FINAL = [ "succeeded", ...LOGIN_TERMINAL_FAILURES ];
const IN_PROGRESS_HINT = ": another sign-in attempt for this account is still running; wait for it to finish or cancel it with \"wx auth cancel <operation-id>\"";
const CLI_OUTPUT_LIMIT = 256 * 1024;
/** The CLI stops waiting this many seconds after its own login timeout. */
const CLI_WAIT_MARGIN_SECONDS = 45;
/** A login attempt that ended before the phone confirmed it; a new QR code can replace it. */
const RETRYABLE_LOGIN = [ "timeout", "expired", "rejected" ];
const DAEMON_STOP_CLI_TIMEOUT_SECONDS = 8;
const DAEMON_STOP_TIMEOUT_MS = 10_000;

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new AgentBootstrapError("aborted", "agent-wechat bootstrap was aborted");
}

async function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    aborted(signal);
  }
  let listener: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        listener = () => reject(new AgentBootstrapError("aborted", "agent-wechat bootstrap was aborted"));
        signal.addEventListener("abort", listener, { once: true });
      }),
    ]);
  } finally {
    if (listener) signal.removeEventListener("abort", listener);
  }
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await bounded(new Promise<void>(resolve => { timer = setTimeout(resolve, ms); }), signal);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface NativeRuntime {
  resolveNative(): Promise<string>
  installNative(options?: { fetchOptions?: { timeoutMs?: number } }): Promise<string>
}

/** Use the CLI package's verified installer rather than downloading a binary ourselves. */
async function resolveBinary(signal: AbortSignal): Promise<string> {
  let runtime: NativeRuntime;
  try {
    const specifier = "@agent-wechat/cli/scripts/native-runtime.mjs";
    runtime = await import(specifier) as NativeRuntime;
  } catch {
    throw new AgentBootstrapError("cli_missing", "Install @agent-wechat/cli before starting agent-wechat");
  }
  aborted(signal);
  try {
    return await bounded(runtime.resolveNative(), signal);
  } catch {
    aborted(signal);
    // An explicit override must never trigger a download or silently change executables.
    if (process.env["AGENT_WECHAT_NATIVE_BINARY"]) throw new AgentBootstrapError("binary_invalid", "Configured agent-wechat binary could not be verified");
    await bounded(runtime.installNative({ fetchOptions: { timeoutMs: 30_000 } }), signal);
    return bounded(runtime.resolveNative(), signal);
  }
}

async function startDaemon(binary: string, args: string[], signal: AbortSignal): Promise<void> {
  aborted(signal);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, args, { signal, stdio: "ignore" });
    child.once("error", () => reject(new AgentBootstrapError("daemon_start_failed", "Could not start agent-wechat daemon")));
    child.once("exit", code => code === 0
      ? resolve()
      : reject(new AgentBootstrapError("daemon_start_failed", "agent-wechat daemon start did not succeed")));
  });
}

async function stopDaemon(binary: string, args: string[], signal: AbortSignal): Promise<void> {
  aborted(signal);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, args, { signal, stdio: "ignore" });
    child.once("error", () => reject(new AgentBootstrapError("daemon_stop_failed", "Could not stop agent-wechat daemon")));
    child.once("exit", code => code === 0
      ? resolve()
      : reject(new AgentBootstrapError("daemon_stop_failed", "agent-wechat daemon stop did not succeed")));
  });
}

/** Run the `wx` CLI. An aborted signal kills the child, which never cancels its daemon login on its own. */
async function runCli(invocation: CliInvocation): Promise<CliResult> {
  aborted(invocation.signal);
  return new Promise<CliResult>((resolve, reject) => {
    const env = { ...process.env, ...invocation.env };
    const child = invocation.output === "capture"
      ? spawn(invocation.binary, invocation.args, { env, signal: invocation.signal, stdio: [ "ignore", "pipe", "pipe" ] })
      : spawn(invocation.binary, invocation.args, { env, signal: invocation.signal, stdio: "inherit" });
    let stdout = "";
    let stderr = "";
    const collect = (chunk: Buffer, current: string): string => current.length >= CLI_OUTPUT_LIMIT ? current : (current + chunk.toString("utf8")).slice(0, CLI_OUTPUT_LIMIT);
    child.stdout?.on("data", (chunk: Buffer) => { stdout = collect(chunk, stdout); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = collect(chunk, stderr); });
    child.once("error", () => reject(new AgentBootstrapError(invocation.signal.aborted ? "aborted" : "cli_unavailable", "Could not run the agent-wechat CLI")));
    child.once("exit", code => resolve({ code, stderr, stdout }));
  });
}

export async function decodeQrCode(png: Uint8Array): Promise<string> {
  const [ { PNG }, qrModule ] = await Promise.all([ import("pngjs"), import("jsqr") ]);
  const bytes = Buffer.from(png);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([ 137, 80, 78, 71, 13, 10, 26, 10 ]))) {
    throw new AgentBootstrapError("invalid_qr", "Login QR image is not PNG");
  }
  if (bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 16_000_000) throw new AgentBootstrapError("invalid_qr", "Login QR image is too large");
  const image = PNG.sync.read(bytes, { checkCRC: true });
  const decode = qrModule.default as unknown as (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;
  const decoded = decode(new Uint8ClampedArray(image.data), image.width, image.height);
  if (!decoded?.data) throw new AgentBootstrapError("invalid_qr", "Could not decode the login QR image");
  return decoded.data;
}

function defaults(): BootstrapDependencies {
  return {
    decodeQr: decodeQrCode,
    env: process.env,
    fetch: (url, init) => globalThis.fetch(url, init),
    home: homedir(),
    notify: message => { process.stderr.write(`${message}\n`); },
    readToken: path => readFile(path, "utf8"),
    resolveBinary,
    runCli,
    startDaemon,
    stopDaemon,
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AgentBootstrapError("invalid_response", "Invalid agent-wechat response");
  return value as Record<string, unknown>;
}

function account(value: unknown): BootstrapAccount {
  const item = record(value);
  if (typeof item["id"] !== "string" || !item["id"]) throw new AgentBootstrapError("invalid_response", "Invalid agent-wechat account");
  return item as unknown as BootstrapAccount;
}

function operation(value: unknown, accountId: string): BootstrapOperation {
  const item = record(value);
  if (typeof item["id"] !== "string" || !item["id"] || item["accountId"] !== accountId || typeof item["state"] !== "string") {
    throw new AgentBootstrapError("invalid_response", "Invalid agent-wechat operation");
  }
  return item as unknown as BootstrapOperation;
}

function localUrl(url: URL): boolean {
  return url.protocol === "http:" && [ "localhost", "127.0.0.1", "[::1]" ].includes(url.hostname);
}

function errorCode(value: unknown): string | undefined {
  const code = record(value)["code"];
  return typeof code === "string" && /^[a-z0-9_]{1,80}$/.test(code) ? code : undefined;
}

/** Report a daemon refusal with its own error code, without echoing the rest of the payload. */
async function daemonFailure(response: BootstrapResponse, signal: AbortSignal): Promise<AgentBootstrapError> {
  let code: string | undefined;
  try {
    code = errorCode(record(await bounded(response.json(), signal))["error"]);
  } catch {
    aborted(signal);
  }
  const hint = code === "operation_in_progress" ? IN_PROGRESS_HINT : "";
  return new AgentBootstrapError(`http_${response.status}`, `agent-wechat request failed (HTTP ${response.status}${code ? ` ${code}` : ""})${hint}`, code);
}

/** The `--json` error envelope the CLI prints on stderr: {"error":{"code","message",...}}. */
function cliErrorCode(stderr: string): string | undefined {
  for (const candidate of [ stderr, ...stderr.trim().split("\n").reverse() ]) {
    try {
      const code = errorCode(record(JSON.parse(candidate))["error"]);
      if (code) return code;
    } catch {
      // Not an error envelope; try the next line.
    }
  }
  return undefined;
}

export interface ValidatedBootstrapOptions {
  baseUrl: string
  url: URL
  timeoutMs: number
  interval: number
  mode: AgentLoginMode
}

/** Validate bootstrap options up front so Puppet startup fails fast on invalid configuration. */
export function validateBootstrapOptions(options: AgentBootstrapOptions = {}): ValidatedBootstrapOptions {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const interval = options.pollIntervalMs ?? 1_000;
  const mode = options.login ?? "auto";
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || !Number.isInteger(interval) || interval < 1 || !LOGIN_MODES.includes(mode)) {
    throw new AgentBootstrapError("invalid_options", "Bootstrap timeout and polling interval must be positive integers");
  }
  const rawEndpoint = options.endpoint ?? options.baseUrl ?? "http://localhost:6174";
  const rawPath = rawEndpoint.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/)[0] ?? "";
  if (rawEndpoint.includes("\\") || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath)) {
    throw new AgentBootstrapError("invalid_endpoint", "Use an HTTP(S) daemon URL without path traversal, credentials, query or fragment");
  }
  const url = new URL(rawEndpoint);
  if (![ "http:", "https:" ].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(url.pathname)) {
    throw new AgentBootstrapError("invalid_endpoint", "Use an HTTP(S) daemon URL without path traversal, credentials, query or fragment");
  }
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  const baseUrl = `${url.origin}${normalizedPath}`;
  const baseForResolve = new URL(`${normalizedPath}/`, url.origin);
  return { baseUrl, interval, mode, timeoutMs, url: baseForResolve };
}

interface Session {
  deps: BootstrapDependencies
  baseUrl: string
  url: URL
  dataDir: string
  token: string
  signal: AbortSignal
  request(path: string, method?: string, body?: unknown): Promise<BootstrapResponse>
  json(path: string, method?: string, body?: unknown): Promise<unknown>
  /** Best-effort cancellation of an operation this bootstrap started. Never throws. */
  cancel(path: string): Promise<void>
}

/** Reach the daemon (starting a local one when permitted), authenticate the API token and expose its routes. */
async function openSession(
  deps: BootstrapDependencies,
  options: AgentBootstrapOptions,
  baseUrl: string,
  url: URL,
  dataDir: string,
  signal: AbortSignal,
  timeoutMs: number,
  interval: number,
  onDaemonStarted: (stop: () => Promise<void>) => void,
): Promise<Session> {
  const resolvePath = (path: string): string => new URL(path.replace(/^\/+/, ""), url).href;
  const health = async(): Promise<boolean> => {
    const probe = new AbortController();
    const abortProbe = () => probe.abort();
    signal.addEventListener("abort", abortProbe, { once: true });
    const healthTimer = setTimeout(abortProbe, Math.min(1500, timeoutMs));
    try {
      const response = await bounded(deps.fetch(resolvePath("health"), { redirect: "error", signal: probe.signal }), probe.signal);
      return response.ok && record(await bounded(response.json(), probe.signal))["status"] === "ok";
    } catch {
      aborted(signal);
      return false;
    } finally {
      clearTimeout(healthTimer);
      signal.removeEventListener("abort", abortProbe);
    }
  };
  if (!await health()) {
    if (!localUrl(url) || options.autoStart === false) throw new AgentBootstrapError("daemon_unavailable", "agent-wechat daemon is unavailable at the configured endpoint");
    const binary = await bounded(deps.resolveBinary(signal), signal);
    // clap accepts SocketAddr here, so a hostname such as localhost must be normalized.
    const listenHost = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
    const listen = `${listenHost}:${url.port || "80"}`;
    const stopArgs = [ "--data-dir", dataDir, "--listen", listen, "daemon", "stop", "--timeout", String(DAEMON_STOP_CLI_TIMEOUT_SECONDS) ];
    let stopPromise: Promise<void> | undefined;
    const stop = (): Promise<void> => {
      stopPromise ??= (async() => {
        const scope = new AbortController();
        const timer = setTimeout(() => scope.abort(), DAEMON_STOP_TIMEOUT_MS);
        try {
          await bounded(deps.stopDaemon(binary, stopArgs, scope.signal), scope.signal);
        } finally {
          clearTimeout(timer);
        }
      })();
      return stopPromise;
    };
    try {
      await bounded(deps.startDaemon(binary, [ "--data-dir", dataDir, "--listen", listen, "daemon", "start" ], signal), signal);
    } catch (error) {
      if (signal.aborted) onDaemonStarted(stop);
      throw error;
    }
    onDaemonStarted(stop);
    while (!await health()) await pause(interval, signal);
  }
  const token = (options.token ?? deps.env["WECHATY_PUPPET_PADLOCAL_TOKEN"]
    ?? await bounded(deps.readToken(join(dataDir, "api-token")).catch(() => undefined), signal))?.trim();
  if (!token || /[\r\n]/.test(token)) throw new AgentBootstrapError("token_missing", "Set a daemon API token or provide a readable dataDir/api-token");
  const request = async(path: string, method = "GET", body?: unknown): Promise<BootstrapResponse> => {
    let response: BootstrapResponse;
    try {
      response = await bounded(deps.fetch(resolvePath(path), {
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        method,
        redirect: "error",
        signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }), signal);
    } catch (error) {
      aborted(signal);
      if (error instanceof AgentBootstrapError) throw error;
      throw new AgentBootstrapError("daemon_unavailable", "Could not reach the agent-wechat daemon at the configured endpoint");
    }
    if (!response.ok) throw await daemonFailure(response, signal);
    return response;
  };
  const cancel = async(path: string): Promise<void> => {
    const scope = new AbortController();
    const cancelTimer = setTimeout(() => scope.abort(), 3000);
    try {
      await deps.fetch(resolvePath(path), { headers: { Authorization: `Bearer ${token}` }, method: "DELETE", redirect: "error", signal: scope.signal });
    } catch {
      // Best effort: the daemon expires an abandoned login on its own.
    } finally {
      clearTimeout(cancelTimer);
    }
  };
  return {
    baseUrl,
    cancel,
    dataDir,
    deps,
    json: async(path, method, body) => bounded((await request(path, method, body)).json(), signal),
    request,
    signal,
    token,
    url,
  };
}

function canRetryLogin(state: string): boolean {
  return RETRYABLE_LOGIN.includes(state);
}

/** A login this client cancelled can stay in the daemon's in-progress set for a moment. */
const RELEASE_RETRY_MS = 250;
/** Waiting longer than this means a different client's login holds the account, not a winding-down cancel. */
const RELEASE_RETRY_LIMIT = 40;

function loginBlocked(error: unknown): boolean {
  return error instanceof AgentBootstrapError && error.daemonCode === "operation_in_progress";
}

/** Start a login, retrying while the daemon still counts the attempt this client cancelled as running. */
async function startWhenReleased<T>(start: () => Promise<T>, scope: AbortSignal): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await start();
    } catch (error) {
      if (!loginBlocked(error) || tries >= RELEASE_RETRY_LIMIT) throw error;
      await pause(RELEASE_RETRY_MS, scope);
    }
  }
}

/** The time one login attempt may wait. A new attempt starts a fresh window. */
interface LoginWindow {
  /** The current attempt's signal: aborted when its wait is over, or when the bootstrap is aborted. */
  signal(): AbortSignal
  remainingMs(): number
  renew(): void
  stop(): void
}

/** Report one scan to the listener, if there is one. */
async function report(callbacks: AgentBootstrapCallbacks, scan: BootstrapScan, signal: AbortSignal): Promise<void> {
  await bounded(Promise.resolve(callbacks.onScan?.(scan)), signal);
}

/** How a login attempt that showed a QR code ended, or undefined when there is nothing to report. */
function closingScan(scan: BootstrapScan | undefined, state: string): BootstrapScan | undefined {
  if (!scan) return undefined;
  if (state === "succeeded") return { ...scan, status: "confirmed" };
  if (state === "timeout" || state === "expired") return { ...scan, status: "timeout" };
  if (state === "cancelled" || state === "rejected") return { ...scan, status: "cancelled" };
  return undefined;
}

/**
 * Report the QR code of a login operation: a new generation is fetched and decoded, and a status
 * change of a known code is reported without fetching it again. Returns the scan last reported.
 */
async function scanQr(
  session: Session,
  root: string,
  op: BootstrapOperation,
  callbacks: AgentBootstrapCallbacks,
  lastScan: BootstrapScan | undefined,
  signal: AbortSignal,
): Promise<BootstrapScan | undefined> {
  const generation = op.result?.qrGeneration;
  if (LOGIN_FINAL.includes(op.state) || !op.result?.qrAvailable || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation <= 0) return lastScan;
  const status: BootstrapScanStatus = op.state === "awaiting_approval" ? "scanned" : "waiting";
  if (lastScan && lastScan.generation === generation) {
    if (lastScan.status === status) return lastScan;
    const updated: BootstrapScan = { ...lastScan, status };
    await report(callbacks, updated, signal);
    return updated;
  }
  let qrcode: string;
  try {
    const response = await bounded(session.request(`${root}/account-operations/${encodeURIComponent(op.id)}/qr?generation=${generation}`), signal);
    if (!response.headers.get("content-type")?.startsWith("image/png")) throw new AgentBootstrapError("invalid_qr", "Login QR response is not PNG");
    const bytes = new Uint8Array(await bounded(response.arrayBuffer(), signal));
    if (bytes.byteLength > 1024 * 1024) throw new AgentBootstrapError("invalid_qr", "Login QR response exceeds 1 MiB");
    qrcode = await bounded(session.deps.decodeQr(bytes), signal);
  } catch (error) {
    // A code superseded while it was being fetched is reported again on a later poll.
    if (!(error instanceof AgentBootstrapError) || error.code !== "http_409") throw error;
    return lastScan;
  }
  const scan: BootstrapScan = { generation, qrcode, status };
  await report(callbacks, scan, signal);
  return scan;
}

/** Everything one `wx auth login` run needs, from the binary to the scan listener. */
interface CliLogin {
  session: Session
  root: string
  accountId: string
  binary: string
  env: Record<string, string>
  callbacks: AgentBootstrapCallbacks
  interval: number
  /** Whether the HTTP login may replace a CLI that could not be run. */
  fallback: boolean
  /** Wait for a just-cancelled attempt to leave the daemon's in-progress set before the next one. */
  releaseWait: boolean
  window: LoginWindow
}

/** Report every QR code of an attached CLI login until the attempt ends or is cancelled. */
async function watchQr(login: CliLogin, started: BootstrapOperation, path: string, scope: AbortSignal, scans: { last?: BootstrapScan }): Promise<void> {
  let op = started;
  for (;;) {
    scans.last = await scanQr(login.session, login.root, op, login.callbacks, scans.last, scope);
    await pause(login.interval, scope);
    op = operation(await bounded(login.session.json(path), scope), login.accountId);
  }
}

/**
 * Attach the CLI to a login operation and wait for it to return. A caller that listens for scan
 * events is given every QR code through those events, so the CLI's own display stays silent;
 * without a listener the CLI shows the code itself. Returns the CLI's exit code.
 */
async function attach(login: CliLogin, started: BootstrapOperation, args: string[], path: string, scans: { last?: BootstrapScan }): Promise<number | null> {
  const { binary, callbacks, env, session, window } = login;
  const { deps } = session;
  const outer = window.signal();
  if (!callbacks.onScan) return (await bounded(deps.runCli({ args, binary, env, output: "inherit", signal: outer }), outer)).code;
  // The watcher and the CLI share one scope: whichever ends first stops the other.
  const scope = new AbortController();
  const stop = () => scope.abort();
  outer.addEventListener("abort", stop, { once: true });
  let failure: unknown;
  const watching = watchQr(login, started, path, scope.signal, scans).catch(error => {
    if (scope.signal.aborted) return;
    failure = error;
    scope.abort();
  });
  try {
    return (await bounded(deps.runCli({ args, binary, env, output: "capture", signal: scope.signal }), scope.signal)).code;
  } catch (error) {
    if (failure !== undefined) throw failure;
    throw error;
  } finally {
    scope.abort();
    outer.removeEventListener("abort", stop);
    await watching;
  }
}

/**
 * Run one `wx auth login` attempt. Returns the final operation state, or undefined when the CLI
 * itself could not be used and the caller may fall back to the HTTP login.
 */
async function cliAttempt(login: CliLogin, args: string[]): Promise<string | undefined> {
  const { accountId, binary, env, fallback, session, window } = login;
  const { deps, signal } = session;
  const scope = window.signal();
  const start = async(): Promise<BootstrapOperation | undefined> => {
    const detached = await bounded(deps.runCli({ args: [ "--json", ...args, "--detach" ], binary, env, output: "capture", signal: scope }), scope);
    let launched: BootstrapOperation | undefined;
    try { launched = operation(JSON.parse(detached.stdout), accountId); } catch { launched = undefined; }
    if (!launched) {
      const code = cliErrorCode(detached.stderr);
      if (login.fallback && (detached.code === 2 || code === "endpoint_unavailable")) return undefined;
      const hint = code === "operation_in_progress" ? IN_PROGRESS_HINT : "";
      throw new AgentBootstrapError("cli_login_failed", `wx auth login could not start${code ? ` (${code})` : ""}${hint}`, code);
    }
    return launched;
  };
  let started: BootstrapOperation | undefined;
  try {
    // Start detached to learn the operation id, then attach with the same key so this process
    // can report the QR code and still cancel the attempt.
    started = login.releaseWait ? await startWhenReleased(start, scope) : await start();
  } catch (error) {
    aborted(signal);
    if (scope.aborted) return "timeout";
    if (fallback && error instanceof AgentBootstrapError && error.code === "cli_unavailable") return undefined;
    throw error;
  }
  if (!started) return undefined;
  const path = `${login.root}/account-operations/${encodeURIComponent(started.id)}`;
  const scans: { last?: BootstrapScan } = {};
  let settled = LOGIN_FINAL.includes(started.state);
  try {
    let exit: number | null = null;
    if (!settled) exit = await attach(login, started, args, path, scans);
    // Once attach finishes without aborting, verify the final state against the outer signal so an
    // attempt timer expiring right after login confirmation cannot falsely cancel a completed login.
    const final = operation(await bounded(session.json(path), signal), accountId);
    settled = LOGIN_FINAL.includes(final.state);
    if (!settled) throw new AgentBootstrapError(exit === 7 ? "timeout" : "cli_login_failed", "wx auth login stopped before the login was confirmed");
    const closing = closingScan(scans.last, final.state);
    if (closing) await report(login.callbacks, closing, signal);
    return final.state;
  } catch (error) {
    if (!settled) await session.cancel(path);
    aborted(signal);
    // The window ended, or the CLI gave up waiting: either way a new QR code can replace this attempt.
    if (scope.aborted || (error instanceof AgentBootstrapError && error.code === "timeout")) {
      const closing = closingScan(scans.last, "timeout");
      if (closing) await report(login.callbacks, closing, signal);
      return "timeout";
    }
    throw error;
  }
}

/**
 * Sign in with `wx auth login`, asking for a new QR code whenever an attempt expires or is
 * rejected. Returns true once the daemon reports the login succeeded; false means the CLI itself
 * could not be used and the caller may fall back to the HTTP login.
 */
async function cliLogin(login: CliLogin): Promise<boolean> {
  const { accountId, session, window } = login;
  for (let attempt = 1; ; attempt++) {
    aborted(session.signal);
    // Every attempt gets its own wait window. The CLI gives up its own login wait before this one
    // ends; when the window ends first the CLI is stopped with it.
    window.renew();
    const rawSeconds = Math.min(900, Math.max(30, Math.floor(window.remainingMs() / 1000) - CLI_WAIT_MARGIN_SECONDS));
    // Daemon QR codes rotate every 240s; snap slightly-over multiples down so the last code is not cut short.
    const seconds = rawSeconds > 240 && rawSeconds % 240 < 60 ? rawSeconds - (rawSeconds % 240) : rawSeconds;
    const args = [ "--server", session.baseUrl, "--data-dir", session.dataDir, "--account", accountId, "auth", "login", "--idempotency-key", randomUUID(), "--timeout", String(seconds) ];
    const state = await cliAttempt(login, args);
    if (state === undefined) return false;
    if (state === "succeeded") return true;
    if (!canRetryLogin(state)) throw new AgentBootstrapError(`operation_${state}`, `agent-wechat account operation ${state}`);
    // The daemon may still count the finished attempt as running while its worker winds down.
    login.releaseWait = true;
    session.deps.notify(`agent-wechat: login ${state}; requesting a new QR code (attempt ${attempt + 1})`);
  }
}

/**
 * Connect an authenticated account, or run the HTTP login for an unauthenticated one. Returns once
 * the daemon reports success; a login this call started is cancelled when it does not finish.
 */
async function httpSignIn(
  session: Session,
  root: string,
  selected: BootstrapAccount,
  connecting: boolean,
  callbacks: AgentBootstrapCallbacks,
  interval: number,
  onNeedsLogin: () => Promise<boolean>,
  window: LoginWindow,
): Promise<void> {
  const { deps, signal } = session;
  // A connect operation is bounded by the startup timeout; a login attempt by its own window.
  let scope = signal;
  let login: string | undefined;
  let settled = false;
  let lastScan: BootstrapScan | undefined;
  let attempts = 0;
  let releaseWait = false;
  const startLogin = async(): Promise<BootstrapOperation> => {
    login = undefined;
    settled = true;
    lastScan = undefined;
    // Clear the startup deadline and stop the previous attempt before waiting for a new login.
    window.renew();
    attempts++;
    // Starting the login can wait for the daemon to release the previous attempt. That wait uses the
    // caller's lifetime, and only the login itself is given the fresh window.
    const request = () => bounded(session.json(`${root}/auth/login`, "POST", {}), signal);
    const started = operation(releaseWait ? await startWhenReleased(request, signal) : await request(), selected.id);
    window.renew();
    scope = window.signal();
    releaseWait = false;
    login = started.id;
    settled = false;
    return started;
  };
  const expired = async(): Promise<void> => {
    // A login left running would reject the next attempt with operation_in_progress, so release it.
    if (login) await session.cancel(`${root}/account-operations/${encodeURIComponent(login)}`);
    login = undefined;
    releaseWait = true;
    const closing = closingScan(lastScan, "timeout");
    if (closing) await report(callbacks, closing, signal);
    deps.notify(`agent-wechat: login timeout; requesting a new QR code (attempt ${attempts + 1})`);
  };
  const connect = async(): Promise<BootstrapOperation | "online"> => {
    for (let tries = 0; ; tries++) {
      try {
        return operation(await session.json(`${root}/connect`, "POST"), selected.id);
      } catch (error) {
        if (!loginBlocked(error) || tries >= RELEASE_RETRY_LIMIT) throw error;
        const current = account(await session.json(root));
        if (current.authenticated === true && current.connection === "online") return "online";
        await pause(RELEASE_RETRY_MS, signal);
      }
    }
  };
  try {
    let op: BootstrapOperation;
    if (connecting) {
      const started = await connect();
      if (started === "online") return;
      op = started;
    } else {
      op = await startLogin();
    }
    for (;;) {
      aborted(signal);
      if (connecting && [ "needs_login", "needs_review" ].includes(op.state)) {
        if (await onNeedsLogin()) return;
        connecting = false;
        op = await startLogin();
        continue;
      }
      if (op.state === "succeeded") {
        settled = true;
        const closing = closingScan(lastScan, op.state);
        if (closing) await report(callbacks, closing, signal);
        return;
      }
      if (LOGIN_TERMINAL_FAILURES.includes(op.state)) {
        settled = true;
        const closing = closingScan(lastScan, op.state);
        if (closing) await report(callbacks, closing, signal);
        if (login && canRetryLogin(op.state)) {
          releaseWait = true;
          deps.notify(`agent-wechat: login ${op.state}; requesting a new QR code (attempt ${attempts + 1})`);
          op = await startLogin();
          continue;
        }
        throw new AgentBootstrapError(`operation_${op.state}`, `agent-wechat account operation ${op.state}`);
      }
      try {
        lastScan = await scanQr(session, root, op, callbacks, lastScan, scope);
        await pause(interval, scope);
        op = operation(await bounded(session.json(`${root}/account-operations/${encodeURIComponent(op.id)}`), scope), selected.id);
      } catch (error) {
        aborted(signal);
        if (!scope.aborted) throw error;
        await expired();
        op = await startLogin();
      }
    }
  } catch (error) {
    // A login left running would reject the next start with operation_in_progress, so release it.
    if (login && !settled) await session.cancel(`${root}/account-operations/${encodeURIComponent(login)}`);
    throw error;
  }
}

/**
 * Establish a daemon connection and authenticate one account. A local daemon auto-started by this
 * call is stopped on failure or abort, and returned with an idempotent `stopDaemon` handle on success.
 */
export async function bootstrapAgent(
  options: AgentBootstrapOptions = {},
  callbacks: AgentBootstrapCallbacks = {},
  signal?: AbortSignal,
  dependencies: Partial<BootstrapDependencies> = {},
): Promise<AgentBootstrapResult> {
  const deps = { ...defaults(), ...dependencies };
  const { baseUrl, interval, mode, timeoutMs, url } = validateBootstrapOptions(options);
  const dataDir = options.dataDir ?? join(deps.env["XDG_DATA_HOME"] || join(deps.home, ".local", "share"), "agent-wechat");
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const state = { timedOut: false };
  const active = controller.signal;
  // Reaching the daemon and connecting an authenticated account are bounded by timeoutMs. A login
  // attempt is bounded by its own window instead, so an expired one can be replaced by a new QR code.
  const startupTimer = setTimeout(() => { state.timedOut = true; controller.abort(); }, timeoutMs);
  let deadline = Date.now() + timeoutMs;
  let attempt: AbortController | undefined;
  let attemptTimer: ReturnType<typeof setTimeout> | undefined;
  let managedStop: (() => Promise<void>) | undefined;
  active.addEventListener("abort", () => attempt?.abort(), { once: true });
  const stopTimers = (): void => {
    clearTimeout(startupTimer);
    if (attemptTimer) clearTimeout(attemptTimer);
    attemptTimer = undefined;
  };
  const renew = (): void => {
    stopTimers();
    attempt?.abort();
    attempt = new AbortController();
    deadline = Date.now() + timeoutMs;
    attemptTimer = setTimeout(() => attempt?.abort(), timeoutMs);
  };
  const loginWindow: LoginWindow = { remainingMs: () => deadline - Date.now(), renew, signal: () => attempt?.signal ?? active, stop: stopTimers };
  try {
    const session = await openSession(deps, options, baseUrl, url, dataDir, active, timeoutMs, interval, stop => { managedStop = stop; });
    const list = record(await session.json("/v1/accounts"))["items"];
    if (!Array.isArray(list)) throw new AgentBootstrapError("invalid_response", "Invalid agent-wechat account list");
    let selected = options.accountId ? list.map(account).find(item => item.id === options.accountId) : list.length ? account(list[0]) : undefined;
    if (!selected) selected = account(await session.json("/v1/accounts", "POST", options.accountId ? { id: options.accountId } : {}));
    const accountId = selected.id;
    const root = `/v1/accounts/${encodeURIComponent(accountId)}`;
    const eventCursor = record(await session.json(`${root}/events?newest=true&limit=1`))["nextCursor"];
    if (typeof eventCursor !== "string" || !/^\d+$/.test(eventCursor)) throw new AgentBootstrapError("invalid_response", "Invalid agent-wechat event cursor");
    const authenticated = async(): Promise<AgentBootstrapResult> => {
      loginWindow.stop();
      const current = account(await bounded(session.json(root), active));
      if (current.authenticated !== true) throw new AgentBootstrapError("not_authenticated", "agent-wechat operation completed without authentication");
      return {
        account: current,
        accountId: current.id,
        baseUrl: session.baseUrl,
        dataDir,
        eventCursor,
        startedDaemon: Boolean(managedStop),
        ...(managedStop ? { stopDaemon: managedStop } : {}),
        token: session.token,
      };
    };
    if (selected.authenticated === true && selected.connection === "online") {
      const result = await authenticated();
      return result;
    }
    if (selected.authenticated === true && selected.connection === "reconnecting") {
      while (selected.authenticated === true && selected.connection === "reconnecting") {
        await pause(interval, active);
        selected = account(await session.json(root));
      }
      if (selected.authenticated === true && selected.connection === "online") {
        const result = await authenticated();
        return result;
      }
    }
    const cliAllowed = mode === "cli" || (mode === "auto" && localUrl(url));
    const throughCli = async(): Promise<boolean> => {
      if (!cliAllowed) return false;
      const binary = await bounded(session.deps.resolveBinary(active), active);
      return cliLogin({
        accountId,
        binary,
        callbacks,
        env: { AGENT_WECHAT_TOKEN: session.token },
        fallback: mode === "auto",
        interval,
        releaseWait: false,
        root,
        session,
        window: loginWindow,
      });
    };
    if (selected.authenticated !== true && await throughCli()) {
      const result = await authenticated();
      return result;
    }
    await httpSignIn(session, root, selected, selected.authenticated === true, callbacks, interval, throughCli, loginWindow);
    const result = await authenticated();
    return result;
  } catch (error) {
    stopTimers();
    const timedOut = state.timedOut;
    const wasAborted = active.aborted;
    if (managedStop) {
      await managedStop().catch(stopError => {
        deps.notify(`agent-wechat: failed to stop auto-started daemon: ${stopError instanceof Error ? stopError.message : String(stopError)}`);
      });
    }
    if (timedOut) throw new AgentBootstrapError("timeout", "agent-wechat bootstrap timed out");
    if (wasAborted) throw new AgentBootstrapError("aborted", "agent-wechat bootstrap was aborted");
    if (error instanceof AgentBootstrapError && error.code === "aborted") throw new AgentBootstrapError("timeout", "agent-wechat bootstrap timed out");
    throw error;
  } finally {
    stopTimers();
    signal?.removeEventListener("abort", abort);
  }
}
