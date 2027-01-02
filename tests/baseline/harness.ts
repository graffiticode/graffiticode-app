// Phase 0.5 behaviour baseline: runs the console's GraphQL handler (and, through
// it, the MCP tools) in-process against the Firestore emulator, with every
// other external dependency faked on loopback. Nothing here may reach the
// network: the fetch router and the axios adapter refuse unknown hosts.
//
// Order matters. Console modules read most of their configuration at import
// (NEXT_PUBLIC_GC_API_URL, GENERATION_QUEUE_*, ...), so start() brings up the
// fakes, sets the environment and installs the interceptors first, and only
// then imports the handler.

import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CONSOLE = path.join(ROOT, "packages/console");
const STATIC = (lang: string) => {
  // An offline fixture first (tests/baseline/fixtures/lNNNN): a language with no npm package.
  const fixture = path.join(ROOT, `tests/baseline/fixtures/l${lang}`);
  if (existsSync(fixture)) return fixture;
  const dir = path.join(ROOT, `node_modules/@graffiticode/l${lang}/dist/static`);
  return existsSync(dir) ? dir : path.join(ROOT, "node_modules/@graffiticode/l0175/dist/static");
};

export const PROJECT = process.env.GCLOUD_PROJECT || "demo-baseline";
export const JOB_SECRET = "baseline-job-secret";
export const FREE_PLAN_KEY = "baseline-free-plan-key";
export const TRIAL_UID = "trial-uid";
const WORKER_URL = "http://worker.baseline.test/api/generate-job";

// --- small http helpers ------------------------------------------------------

function listen(handler: http.RequestListener): Promise<{ server: http.Server; origin: string }> {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// An unsigned JWT: the console decodes `sub` from Firebase ID tokens without
// verifying them (api-credentials.ts), so tests only need the payload.
export function fakeIdToken(uid: string) {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: uid, user_id: uid })}.sig`;
}

// --- the fake backend (api.graffiticode.org + auth.graffiticode.org) --------

export type Calls = Array<{ method: string; path: string; body?: any; headers: http.IncomingHttpHeaders }>;

export type CompileResponder = (req: { id: string; connectionId: string; idempotencyKey: string; data?: unknown; authorization?: string }) =>
  { status: number; body: unknown };

// POST /command and GET /command/:id (C6, D3). `id` is the command's id for a
// status read, absent for a POST. `version`: the request's
// X-Graffiticode-Command-Version header, or null when it sent none. A
// response with `drop` ends the connection without answering (a transport
// failure).
export type CommandResponder = (req: { method: "POST" | "GET"; id?: string; taskId?: string; connectionId?: string; idempotencyKey?: string; version: string | null }) =>
  { status: number; body: unknown; drop?: true };

export type ReconcileResponder = (req: { connectionId: string; idempotencyKey: string }) =>
  { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;

export type ActAsResponder = (req: { identity: string; purpose: string; uid: string; subject: string; grant: string }) =>
  { status: number; body: unknown };

export const ACT_AS_SECRET = "baseline-act-as-grant-secret-0123456789abcdef";
export const CONSOLE_IDENTITY = "idt|console-run@graffiticode-app.iam.gserviceaccount.com|urn:graffiticode:auth";

type BackendState = {
  actAs: ActAsResponder;
  compile: CompileResponder;
  command: CommandResponder;
  reconcile: ReconcileResponder;
  policy: PolicyResponder | null;
  accountLookup: AccountLookupResponder;
  connections: any[];
  tasks: Map<string, any>;
  // Runs before each GET /task is answered (setTaskGetGate). A response it
  // returns is sent instead of the task, as is (a raw body).
  taskGetGate?: TaskGetGate | null;
  // A language's static assets served from this directory instead of its
  // package or fixture (setStaticDir), for one test file.
  staticDirs: Map<string, string>;
};

const commandVersionOf = (req: http.IncomingMessage) => {
  const v = req.headers["x-graffiticode-command-version"];
  return typeof v === "string" ? v : null;
};

function fakeBackend(calls: Calls, state: BackendState) {
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url!, "http://x");
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: req.method!, path: url.pathname + url.search, body, headers: req.headers });

    // auth.graffiticode.org
    if (req.method === "POST" && url.pathname === "/oauth/verify") {
      const token = String(body?.idToken ?? "");
      // The auth service down (setAuthVerifyDown): a 503, as Cloud Run answers.
      if (state.authVerifyDown) { res.writeHead(503); return res.end("unavailable"); }
      // As the auth service answers: `token` is the verified token's decoded
      // claims, custom claims at the top level. A delegated token (the auth
      // service's act-as token) carries `act`.
      if (token.startsWith("user:")) {
        const uid = token.slice(5);
        return sendJson(res, 200, { status: "success", data: { uid, token: { sub: uid, uid } } });
      }
      if (token.startsWith("delegated:")) {
        const uid = token.slice(10);
        const act = { sub: "console-run@graffiticode-app.iam.gserviceaccount.com", purpose: "generation", subject: "g-1" };
        return sendJson(res, 200, { status: "success", data: { uid, token: { sub: uid, uid, act } } });
      }
      // As the auth service answers: the numeric code in the error body
      // (common/src/http.ts createError) is what marks a definitive refusal.
      return sendJson(res, 401, { status: "error", error: { code: 401, message: "invalid token" } });
    }
    if (req.method === "POST" && url.pathname === "/internal/act-as") {
      const r = state.actAs({ identity: String(req.headers["x-caller-identity"] ?? ""), ...body });
      return sendJson(res, r.status, r.body);
    }
    const exists = url.pathname.match(/^\/authenticate\/ethereum\/internal\/exists\/([^/]+)$/);
    if (req.method === "GET" && exists) {
      const r = state.accountLookup(decodeURIComponent(exists[1]));
      return sendJson(res, r.status, r.body);
    }
    if (req.method === "POST" && url.pathname === "/authenticate/api-key") {
      const token = String(body?.token ?? "");
      const uid = token === FREE_PLAN_KEY ? TRIAL_UID : token.startsWith("key:") ? token.slice(4) : null;
      if (!uid) return sendJson(res, 401, { status: "error", error: { message: "bad key" } });
      return sendJson(res, 200, { status: "success", data: { firebaseCustomToken: `custom:${uid}` } });
    }

    // policy (connections and W5 receipts); POLICY_URL points here when a test sets it
    if (req.method === "GET" && url.pathname === "/v1/connections") {
      return sendJson(res, 200, { status: "success", data: state.connections });
    }
    if (req.method === "GET" && url.pathname === "/v1/shared") {
      return sendJson(res, 200, { status: "success", data: [] });
    }
    if (state.policy && url.pathname.startsWith("/v1/")) {
      const answer = state.policy({ method: String(req.method), path: url.pathname, body });
      if (answer && typeof answer.raw === "string") {
        res.writeHead(answer.status, { "content-type": "application/json" });
        return res.end(answer.raw);
      }
      if (answer) return sendJson(res, answer.status, answer.body);
    }
    if (req.method === "POST" && url.pathname === "/v1/receipts/reconcile") {
      const r = await state.reconcile({ connectionId: body?.connectionId, idempotencyKey: body?.idempotencyKey });
      return sendJson(res, r.status, r.body);
    }

    // api.graffiticode.org
    if (req.method === "GET" && url.pathname === "/lang-overrides") {
      return sendJson(res, 200, { status: "success", data: { langs: [] } });
    }
    const asset = url.pathname.match(/^\/L(\d{4})\/(.+)$/);
    if (req.method === "GET" && asset) {
      // A language asset the test made unavailable (setAssetDown): a 503.
      if (state.assetsDown.has(`L${asset[1]}/${asset[2]}`)) { res.writeHead(503); return res.end("unavailable"); }
      const file = path.join(state.staticDirs.get(asset[1]) ?? STATIC(asset[1]), asset[2]);
      if (!existsSync(file)) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200);
      return res.end(readFileSync(file));
    }
    if (req.method === "POST" && url.pathname === "/task") {
      const task = body?.task;
      const id = createHash("sha256").update(JSON.stringify(task)).digest("hex").slice(0, 20);
      state.tasks.set(id, task);
      return sendJson(res, 200, { status: "success", data: { id } });
    }
    if (req.method === "GET" && url.pathname === "/task") {
      const instead = state.taskGetGate ? await state.taskGetGate() : undefined;
      if (instead) {
        res.writeHead(instead.status, { "content-type": instead.contentType ?? "text/html" });
        return res.end(instead.raw);
      }
      const ids = String(url.searchParams.get("id")).split("+");
      const found = ids.map(id => state.tasks.get(id));
      if (found.some(t => !t)) return sendJson(res, 404, { status: "error", error: { message: "no task" } });
      return sendJson(res, 200, { status: "success", data: found });
    }
    if (req.method === "GET" && url.pathname === "/data") {
      const id = url.searchParams.get("id");
      const r = state.data({ id: String(id) });
      if (r.delayMs) await new Promise(resolve => setTimeout(resolve, r.delayMs));
      if (typeof r.raw === "string") {
        res.writeHead(r.status, { "content-type": "application/json" });
        return res.end(r.raw);
      }
      if (typeof r.cutAfter === "string") {
        // The headers and the partial body reach the client first; then the
        // connection ends mid-body.
        res.writeHead(r.status, { "content-type": "application/json" });
        res.flushHeaders();
        return res.write(r.cutAfter, () => setTimeout(() => res.socket?.destroy(), 50));
      }
      return sendJson(res, r.status, r.body);
    }
    if (req.method === "GET" && url.pathname === "/model") {
      const r = state.model({ id: String(url.searchParams.get("id")), stage: Number(url.searchParams.get("stage") ?? 0) });
      return sendJson(res, r.status, r.body);
    }
    if (req.method === "POST" && url.pathname === "/command") {
      const r = state.command({ method: "POST", taskId: body?.id, connectionId: body?.connectionId, idempotencyKey: body?.idempotencyKey, version: commandVersionOf(req) });
      if (r.drop) return req.socket.destroy();
      return sendJson(res, r.status, r.body);
    }
    const command = url.pathname.match(/^\/command\/([^/]+)$/);
    if (req.method === "GET" && command) {
      const r = state.command({ method: "GET", id: decodeURIComponent(command[1]), version: commandVersionOf(req) });
      if (r.drop) return req.socket.destroy();
      return sendJson(res, r.status, r.body);
    }
    if (req.method === "POST" && url.pathname === "/compile") {
      const r = state.compile({ id: body?.id, connectionId: body?.connectionId, idempotencyKey: body?.idempotencyKey, data: body?.data, authorization: String(req.headers.authorization ?? "") });
      return sendJson(res, r.status, r.body);
    }
    // Publications (publishing through a connection): created with a fresh id
    // per request, and deleted. The calls themselves are in `calls`.
    if (req.method === "POST" && url.pathname === "/publications") {
      return sendJson(res, 200, { status: "success", data: { publicationId: `pub-${calls.filter(c => c.method === "POST" && c.path === "/publications").length}` } });
    }
    if (req.method === "DELETE" && /^\/publications\/[^/]+$/.test(url.pathname)) {
      return sendJson(res, 200, { status: "success", data: {} });
    }
    sendJson(res, 404, { status: "error", error: { message: `fake backend: no route ${req.method} ${url.pathname}` } });
  };
}

// --- the LLM ---------------------------------------------------------------

export type LlmResponder = (req: { system?: string; messages: any[]; model: string }) => string;
// GET /data (a compile, as code generation's verification reads it): its
// answer for a task id. By default a clean compile.
// `cutAfter`: send the status and only this much of the body, then end the
// connection (a body interrupted mid-stream).
// `raw`: send this text as the whole body, as it is (a complete answer that
// isn't JSON).
export type AccountLookupResponder = (accountId: string) => { status: number; body: unknown };
const defaultAccountLookup: AccountLookupResponder = () => ({ status: 200, body: { status: "success", data: { exists: false } } });
// `raw`: send this text as the whole body, as it is (an answer that isn't JSON).
export type PolicyResponder = (req: { method: string; path: string; body: any }) => { status: number; body?: unknown; raw?: string } | undefined;
// `delayMs`: answer only after this long (a data service slower than its caller waits).
export type DataResponder = (req: { id: string }) => { status: number; body: unknown; cutAfter?: string; raw?: string; delayMs?: number };
// GET /model (the compiler model, which Spec reads; console plan B/D): its
// answer for a chain and stage. By default it follows the /data responder: a
// clean read is a value model whose value is that data, so Spec is written from
// the same compiled data as before; a failed read fails the same way.
export type ModelResponder = (req: { id: string; stage: number }) => { status: number; body: unknown };

function sseOf(text: string) {
  const lines = [
    { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return lines.map(l => `event: ${l.type}\ndata: ${JSON.stringify(l)}\n\n`).join("");
}

// --- the harness -------------------------------------------------------------

export type TaskGetGate = () => Promise<void | { status: number; raw: string; contentType?: string }>;
export type Auth = { token: string } | { freePlan: string } | null;

export type Harness = {
  consoleOrigin: string;
  backendOrigin: string;
  calls: Calls;
  external: string[];
  llmRequests: any[];
  jobs: Promise<unknown>[];
  jobPayloads: any[];
  setLlm(fn: LlmResponder, delayMs?: number): void;
  setData(fn: DataResponder): void;
  setModel(fn: ModelResponder): void;
  // Makes a language asset (e.g. "L0175/lexicon.json") answer 503, or serve again.
  setAssetDown(asset: string, down: boolean): void;
  // Serves a language's static assets (lexicon.json, template.gc, …) from
  // `dir`, e.g. a fixture for a language whose package the console doesn't
  // install. Kept across resets: it describes the language, not a test.
  setStaticDir(lang: string, dir: string): void;
  // Makes the auth service's /oauth/verify answer 503, or answer again.
  setAuthVerifyDown(down: boolean): void;
  setCompile(fn: CompileResponder): void;
  setCommand(fn: CommandResponder): void;
  setActAs(fn: ActAsResponder): void;
  setReconcile(fn: ReconcileResponder): void;
  // Any other Policy connection route (create, rotate, share, …): the answer, or undefined for the default (no route).
  setPolicy(fn: PolicyResponder | null): void;
  // The auth service's account-exists lookup (sharing a connection by account ID). By default no account exists.
  setAccountLookup(fn: AccountLookupResponder): void;
  setConnections(connections: any[]): void;
  addTask(task: { lang: string; code: unknown }): string;
  // While set, every GET /task runs the gate before it is answered; null removes it.
  setTaskGetGate(gate: TaskGetGate | null): void;
  enablePolicy(): void;
  disablePolicy(): void;
  gql<T = any>(query: string, variables?: Record<string, unknown>, auth?: Auth, headers?: Record<string, string>): Promise<{ status: number; body: { data?: T; errors?: any[] } & Record<string, any> }>;
  drainJobs(): Promise<void>;
  resetFirestore(): Promise<void>;
  db: any;
  stop(): Promise<void>;
};

export const DEFAULT_PROGRAM = readFileSync(path.join(STATIC("0175"), "template.gc"), "utf8");

export async function start(): Promise<Harness> {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("baseline: FIRESTORE_EMULATOR_HOST is not set; run via `npm run test:baseline`");
  }
  process.chdir(CONSOLE); // the RAG fallback reads ./training relative to cwd

  const calls: Calls = [];
  const external: string[] = [];
  const llmRequests: any[] = [];
  const jobs: Promise<unknown>[] = [];
  const jobPayloads: any[] = [];
  const defaultLlm = (() => "```\n" + DEFAULT_PROGRAM + "\n```") as LlmResponder;
  const defaultCompile = (() => ({ status: 200, body: { status: "success", data: { id: "x" } } })) as CompileResponder;
  // A language whose saves aren't commands: every write compiles, as before C6.
  const defaultCommand = (() => ({ status: 409, body: { status: "error", error: { code: 409, message: "command refused", reason: "commands-not-enabled" }, data: null } })) as CommandResponder;
  const defaultReconcile = (() => ({ status: 200, body: { status: "success", data: { operations: [] } } })) as ReconcileResponder;
  // The real route checks the caller and the grant (backend auth/routes/internal.js);
  // the fake checks the caller and answers with a token the fake verifier accepts.
  const defaultActAs = (({ identity, uid }) => identity === CONSOLE_IDENTITY
    ? { status: 200, body: { status: "success", data: { accessToken: `user:${uid}`, expiresIn: 300 } } }
    : { status: 401, body: { status: "error", error: { message: "caller-rejected" } } }) as ActAsResponder;
  const defaultData: DataResponder = ({ id }) => ({ status: 200, body: { status: "success", data: { compiled: true, id } } });
  const defaultModel: ModelResponder = ({ id, stage }) => {
    const r = state.data({ id });
    const body = r.body as any;
    if (r.status !== 200 || body?.status !== "success") return { status: r.status, body: r.body };
    const ids = id.split("+");
    const lang = state.tasks.get(ids[stage])?.lang ?? null;
    const digest = createHash("sha256").update(JSON.stringify(body.data ?? null)).digest("hex").slice(0, 16);
    return {
      status: 200,
      body: { status: "success", data: {
        available: true, lang: lang && `L${lang}`, taskId: id, stage, stageCount: ids.length, kind: "value", revision: null, digest,
        model: { lang, kind: "value", digest, value: body.data ?? null }, errors: [],
      } },
    };
  };
  const state: BackendState & { llm: LlmResponder; llmDelayMs: number; data: DataResponder; model: ModelResponder; assetsDown: Set<string>; authVerifyDown: boolean } = {
    data: defaultData,
    model: defaultModel,
    assetsDown: new Set<string>(),
    staticDirs: new Map<string, string>(),
    authVerifyDown: false,
    actAs: defaultActAs,
    compile: defaultCompile,
    command: defaultCommand,
    reconcile: defaultReconcile,
    policy: null,
    accountLookup: defaultAccountLookup,
    connections: [],
    tasks: new Map<string, any>(),
    llm: defaultLlm,
    llmDelayMs: 0,
  };

  const backend = await listen(fakeBackend(calls, state));

  Object.assign(process.env, {
    GCLOUD_PROJECT: PROJECT,
    GOOGLE_CLOUD_PROJECT: PROJECT,
    NEXT_PUBLIC_GC_API_URL: backend.origin,
    NEXT_PUBLIC_GC_AUTH_URL: backend.origin,
    NEXT_PUBLIC_FIREBASE_API_KEY: "baseline-firebase-web-key",
    FREE_PLAN_NAMESPACE_SALT: "baseline-salt",
    FREE_PLAN_API_KEY: FREE_PLAN_KEY,
    // The trial account's uid, as production sets it: what the system-account checks key on.
    FREE_PLAN_UID: TRIAL_UID,
    INTERNAL_JOB_SECRET: JOB_SECRET,
    // Connection sharing's account lookup (setAccountLookup); the scoped name, not INTERNAL_API_KEY.
    AUTH_SERVICE_INTERNAL_API_KEY: "baseline-internal-key",
    ACT_AS_GRANT_SECRET: ACT_AS_SECRET,
    GENERATION_QUEUE_LOCAL: "1",
    GENERATION_JOB_URL: WORKER_URL,
    CONSOLE_URL: "http://console.baseline.test",
    ANTHROPIC_API_KEY: "baseline-anthropic-key",
    SCOPE_GATE_ENABLED: "false",
    // "prod" so item billing runs its accounting (Stripe stays a no-op: no key).
    GC_TELEMETRY_ENV: "prod",
  });
  for (const k of ["OPENAI_API_KEY", "STRIPE_SECRET_KEY", "POLICY_URL", "SENDGRID_API_KEY",
    "TWILIO_ACCOUNT_SID", "LANGUAGE_SERVER_BASE_URL", "ENABLE_DSPY_SERVICE", "K_SERVICE"]) {
    delete process.env[k];
  }

  // Policy calls carry Google-signed service identity tokens; stub the minting.
  const { GoogleAuth, OAuth2Client } = await import("google-auth-library");
  // …and their verification, for the console's internal routes: the fake
  // identity tokens (setIdentityTokenProvider below) are `idt|<email>|<audience>`,
  // verified only for the audience they name.
  (OAuth2Client.prototype as any).verifyIdToken = async ({ idToken, audience }: { idToken: string; audience: string }) => {
    const [kind, email, aud] = String(idToken).split("|");
    if (kind !== "idt" || !email || aud !== audience) throw new Error("baseline: identity token did not verify");
    return { getPayload: () => ({ iss: "https://accounts.google.com", email, email_verified: true, aud }) };
  };
  (GoogleAuth.prototype as any).getIdTokenClient = async () => ({
    getRequestHeaders: async () => ({ Authorization: "Bearer baseline-service-identity" }),
  });

  // axios: Anthropic only. Every Anthropic call in the console uses the default
  // instance (llm-generation-service, language-router, spec-generation-service).
  const axios = (await import("axios")).default;
  axios.defaults.adapter = async (config: any) => {
    const url = String(config.url);
    if (url !== "https://api.anthropic.com/v1/messages") {
      external.push(`axios ${config.method} ${url}`);
      throw new Error(`baseline: refused external axios call to ${url}`);
    }
    const req = typeof config.data === "string" ? JSON.parse(config.data) : config.data;
    llmRequests.push(req);
    if (state.llmDelayMs) await new Promise(r => setTimeout(r, state.llmDelayMs));
    const text = state.llm(req);
    if (config.responseType === "stream") {
      return { status: 200, statusText: "OK", headers: {}, config, data: Readable.from([sseOf(text)]) };
    }
    return {
      status: 200, statusText: "OK", headers: {}, config,
      data: { content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: "end_turn" },
    };
  };

  // fetch: loopback passes through; Firebase's token exchange and the
  // generation worker are answered here; anything else is refused.
  const realFetch = globalThis.fetch;
  let jobHandler: any;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    if (url.startsWith("https://identitytoolkit.googleapis.com/")) {
      const { token } = JSON.parse(init?.body ?? "{}");
      const uid = String(token).replace(/^custom:/, "");
      return new Response(JSON.stringify({ idToken: fakeIdToken(uid), refreshToken: "r", expiresIn: "3600" }),
        { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === WORKER_URL) {
      const body = JSON.parse(init?.body ?? "{}");
      jobPayloads.push(body);
      const p = invoke(jobHandler, { method: "POST", headers: lower(init?.headers), body });
      jobs.push(p);
      await p;
      return new Response("{}", { status: 200 });
    }
    external.push(`fetch ${url}`);
    throw new Error(`baseline: refused external fetch to ${url}`);
  }) as typeof fetch;

  // The worker's Cloud Run identity token (the metadata server, in production).
  const { setIdentityTokenProvider } = await import("@graffiticode-app/core/act-as");
  setIdentityTokenProvider(async (audience: string) => `idt|console-run@graffiticode-app.iam.gserviceaccount.com|${audience}`);

  const apiHandler = (await import("../../packages/console/src/pages/api/index")).default;
  jobHandler = (await import("../../packages/console/src/pages/api/generate-job")).default;
  const grantHandler = (await import("../../packages/console/src/pages/api/internal/act-as-grant")).default;
  // The installation's Firestore, as core resolves it (core/src/storage.ts):
  // the harness reads and writes the same handle the code under test uses.
  // (core's db module: utils/db/index default-exports the firebase-admin
  // namespace, which tsx's interop then returns in place of the module.)
  const { db: installationFirestore } = await import("@graffiticode-app/core/db");

  const consoleServer = await listen(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    const raw = await readBody(req);
    const r: any = req;
    r.query = Object.fromEntries(url.searchParams);
    r.body = raw ? JSON.parse(raw) : undefined;
    const handler = url.pathname === "/api/generate-job" ? jobHandler
      : url.pathname === "/api/internal/act-as-grant" ? grantHandler
        : apiHandler;
    await handler(r, nextRes(res));
  });

  async function gql(query: string, variables: Record<string, unknown> = {}, auth: Auth = null, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { "content-type": "application/json", ...headers };
    if (auth && "token" in auth) h.authorization = auth.token;
    if (auth && "freePlan" in auth) h["x-free-plan-session"] = auth.freePlan;
    const res = await realFetch(`${consoleServer.origin}/api`, { method: "POST", headers: h, body: JSON.stringify({ query, variables }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  }

  return {
    consoleOrigin: consoleServer.origin,
    backendOrigin: backend.origin,
    calls, external, llmRequests, jobs, jobPayloads,
    setLlm(fn, delayMs = 0) { state.llm = fn; state.llmDelayMs = delayMs; },
    setData(fn) { state.data = fn; },
    setModel(fn) { state.model = fn; },
    setAuthVerifyDown(down) { state.authVerifyDown = down; },
    setAssetDown(asset, down) { if (down) state.assetsDown.add(asset); else state.assetsDown.delete(asset); },
    setStaticDir(lang, dir) { state.staticDirs.set(lang, dir); },
    setCompile(fn) { state.compile = fn; },
    setCommand(fn) { state.command = fn; },
    setActAs(fn) { state.actAs = fn; },
    setReconcile(fn) { state.reconcile = fn; },
    setPolicy(fn) { state.policy = fn; },
    setAccountLookup(fn) { state.accountLookup = fn; },
    setConnections(connections) { state.connections = connections; },
    setTaskGetGate(gate) {
      state.taskGetGate = gate;
    },
    addTask(task) {
      const id = createHash("sha256").update(JSON.stringify(task)).digest("hex").slice(0, 20);
      state.tasks.set(id, task);
      return id;
    },
    enablePolicy() { process.env.POLICY_URL = backend.origin; },
    disablePolicy() { delete process.env.POLICY_URL; },
    gql,
    async drainJobs() {
      while (jobs.length) await Promise.allSettled(jobs.splice(0));
    },
    async resetFirestore() {
      const host = process.env.FIRESTORE_EMULATOR_HOST;
      await realFetch(`http://${host}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
      // The trial's item budget comes from the trial account's own subscription,
      // and its daily pace is ceil(remaining / days left in the month). Without a
      // seeded plan it falls back to Bronze's 25, which paces to 1 item/day for
      // most of a 30-day month, so any test creating two free-plan items fails
      // depending on the calendar date. Seed a large plan, as production does.
      await installationFirestore().doc(`users/${TRIAL_UID}`).set({ subscription: { plan: "teams", status: "active" } });
      calls.length = 0;
      llmRequests.length = 0;
      jobPayloads.length = 0;
      state.llm = defaultLlm; state.llmDelayMs = 0; state.data = defaultData; state.model = defaultModel; state.assetsDown.clear(); state.authVerifyDown = false;
      state.compile = defaultCompile; state.command = defaultCommand; state.reconcile = defaultReconcile; state.actAs = defaultActAs; state.policy = null; state.accountLookup = defaultAccountLookup;
      state.connections = [];
      delete process.env.POLICY_URL;
    },
    db: installationFirestore(),
    async stop() {
      await this.drainJobs();
      backend.server.close();
      consoleServer.server.close();
      globalThis.fetch = realFetch;
    },
  };
}

function lower(headers: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = String(v);
  return out;
}

// Next's API response helpers over a plain node response.
function nextRes(res: http.ServerResponse) {
  const r: any = res;
  r.status = (code: number) => { res.statusCode = code; return r; };
  r.json = (body: unknown) => { if (!res.headersSent) res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); return r; };
  r.send = (body: unknown) => { res.end(typeof body === "string" ? body : JSON.stringify(body)); return r; };
  return r;
}

// Calls a Next API handler in-process and resolves with its status and body.
function invoke(handler: any, { method, headers, body }: { method: string; headers: Record<string, string>; body: unknown }) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    let out = "";
    const res: any = {
      statusCode: 200, headersSent: false, headers: {} as Record<string, string>,
      setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
      getHeader(k: string) { return this.headers[k.toLowerCase()]; },
      writeHead(code: number, h?: Record<string, string>) { this.statusCode = code; Object.assign(this.headers, h ?? {}); this.headersSent = true; return this; },
      write(chunk: string) { out += chunk; return true; },
      end(chunk?: string) { if (chunk) out += chunk; resolve({ status: this.statusCode, body: out }); return this; },
      status(code: number) { this.statusCode = code; return this; },
      json(b: unknown) { this.end(JSON.stringify(b)); return this; },
      send(b: unknown) { this.end(typeof b === "string" ? b : JSON.stringify(b)); return this; },
    };
    Promise.resolve(handler({ method, headers, body, query: {} }, res)).catch(reject);
  });
}

// Signed-in user tokens the fake auth service accepts.
export const userToken = (uid: string) => `user:${uid}`;
// A token that verifies for uid but is delegated: its claims carry `act`.
export const delegatedToken = (uid: string) => `delegated:${uid}`;
