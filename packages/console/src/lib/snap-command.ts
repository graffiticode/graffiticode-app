// L0013 captures as commands (C5d D3): the console's "Generate thumbnail" calls
// the api's POST /command directly, instead of compiling through the
// compile-to-command bridge.
//
// One capture is one idempotency key, `snap:<itemId>:<uuid>`, made when the
// user asks and reused for every retry of that request: a lost answer, a 429
// or a 5xx is sent again under the same key, and the api answers the command
// that key already names, so a retry never captures twice. A new click while a
// capture of the same item is in flight joins it rather than starting another.
//
// A pending command (another request owns it, or it's still running) is read
// again at its statusUrl until it finishes or the deadline passes. The api
// answers `{ commandId, outcome, result, statusUrl, failure? }`.
//
// The deadline bounds the whole request, network waits included: each call
// gets an AbortSignal for the time left, and is abandoned when it fires even
// if it ignores the signal. A request that ends without a final answer (no
// answer, a timeout, still pending) leaves its outcome unknown, so the prepared
// task, the key and the command it named are kept (CaptureStore): the next
// click resumes that request under the same key instead of starting another
// command. So does a refusal of the credentials (401, 403), and a reply that
// doesn't verify as a command. Only a final answer (a verified completed,
// failed or uncertain command, or a refusal of the request itself) lets the
// next click make a new key.

export type CommandAnswer = { status: number; body: any };
export type SnapOutcome = { commandId: string; outcome: string; result: string };
export type CommandRef = { commandId: string | null; statusUrl: string | null };

export class SnapCommandError extends Error {
  readonly reason: string;
  readonly status: number;
  readonly commandId: string | null;
  // True when the command may still run, or have run: the key is kept for a retry.
  readonly unknown: boolean;
  constructor(message: string, { reason, status, commandId = null, unknown = false }: {
    reason: string; status: number; commandId?: string | null; unknown?: boolean;
  }) {
    super(message);
    this.name = "SnapCommandError";
    this.reason = reason;
    this.status = status;
    this.commandId = commandId;
    this.unknown = unknown;
  }
}

// Only letters, digits and `_:.-`, at most 190 characters (the api's rule).
export const snapCommandKey = (itemId: string, uuid: string) => {
  const key = `snap:${itemId}:${uuid}`;
  if (!/^[A-Za-z0-9_:.-]{1,190}$/.test(key)) throw new Error(`not a valid capture key for item ${itemId}`);
  return key;
};

// A command the api named, checked before anything is decided by it: an id, an
// outcome the api answers, and a statusUrl on the api's command route. A reply
// that isn't one is unverified, and decides nothing about the key.
const OUTCOMES = new Set(["pending", "completed", "failed", "uncertain"]);
export const isCommandData = (data: any) =>
  !!data && typeof data === "object" &&
  typeof data.commandId === "string" && /^c:[A-Za-z0-9]{1,128}$/.test(data.commandId) &&
  typeof data.outcome === "string" && OUTCOMES.has(data.outcome) &&
  typeof data.statusUrl === "string" && data.statusUrl.startsWith("/command/");

// Worth sending again under the same key: nothing answered, the answer was
// lost or unverified, or the api said to come back (429, 5xx).
export const isTransient = ({ status, body }: CommandAnswer) =>
  status === 0 || status === 429 || status >= 500 || (status === 200 && !isCommandData(body?.data));

// A refusal of the credentials (an expired or missing token, a grant not held):
// it says nothing about a command an earlier attempt under the key may have
// started, so the attempt stops and the key is kept for renewed credentials.
const CREDENTIAL_REFUSALS = new Set([401, 403]);

type Deps = {
  send: (key: string, signal: AbortSignal) => Promise<CommandAnswer>;
  read: (statusUrl: string, signal: AbortSignal) => Promise<CommandAnswer>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  // How many times one request is sent (the first included), and the waits between them.
  attempts?: number;
  backoffMs?: (attempt: number) => number;
  pollMs?: number;
  // The whole request, network waits included; and the most one call may take of it.
  deadlineMs?: number;
  requestTimeoutMs?: number;
  // Told the command as soon as an answer names it.
  onCommand?: (ref: CommandRef) => void;
};

type Bounded = CommandAnswer & { timedOut?: boolean };

// One call, given the time left: its signal aborts when the time is up, and the
// call is abandoned then even if it ignores the signal. A call that throws is
// no answer.
const bounded = async (call: (signal: AbortSignal) => Promise<CommandAnswer>, ms: number): Promise<Bounded> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Bounded>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve({ status: 0, body: null, timedOut: true }); }, Math.max(0, ms));
  });
  try {
    const answer = Promise.resolve().then(() => call(controller.signal)).catch((): Bounded => ({ status: 0, body: null }));
    const out = await Promise.race([answer, timeout]);
    return controller.signal.aborted ? { status: 0, body: null, timedOut: true } : out;
  } finally {
    clearTimeout(timer);
  }
};

const refOf = (data: any): CommandRef => ({ commandId: data?.commandId ?? null, statusUrl: data?.statusUrl ?? null });

const finished = (data: any): SnapOutcome => {
  if (data.outcome === "completed") return { commandId: data.commandId, outcome: data.outcome, result: data.result };
  const reason = data.failure?.reason ?? data.reason ?? data.outcome ?? "unknown";
  throw new SnapCommandError(`the capture ${data.outcome}: ${reason}`, { reason, status: 200, commandId: data.commandId ?? null });
};

export async function runSnapCommand(key: string, {
  send,
  read,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
  attempts = 4,
  backoffMs = attempt => 1000 * 2 ** (attempt - 1),
  pollMs = 2000,
  deadlineMs = 120_000,
  requestTimeoutMs = 30_000,
  onCommand = () => {},
}: Deps): Promise<SnapOutcome> {
  const start = now();
  const left = () => deadlineMs - (now() - start);
  const callTime = () => Math.min(requestTimeoutMs, left());
  const unknown = (message: string, reason: string, status: number, commandId: string | null = null) =>
    new SnapCommandError(message, { reason, status, commandId, unknown: true });

  let answer: Bounded = { status: 0, body: null };
  for (let attempt = 1; attempt <= attempts && left() > 0; attempt++) {
    answer = await bounded(signal => send(key, signal), callTime());
    if (!isTransient(answer)) break;
    if (attempt < attempts) await sleep(Math.max(0, Math.min(backoffMs(attempt), left())));
  }
  if (isTransient(answer)) {
    const reason = answer.timedOut ? "timeout"
      : answer.status === 200 ? "unverified-answer"
      : answer.body?.error?.reason ?? "unavailable";
    throw unknown("the capture request went unanswered; its key was kept for a retry", reason, answer.status);
  }
  if (answer.status !== 200) {
    const reason = answer.body?.error?.reason ?? `http-${answer.status}`;
    if (CREDENTIAL_REFUSALS.has(answer.status)) {
      throw unknown(`the capture's credentials were refused (${reason}); its key was kept for a retry`, reason, answer.status);
    }
    throw new SnapCommandError(`the capture was refused: ${reason}`, { reason, status: answer.status });
  }
  let data = answer.body.data;
  onCommand(refOf(data));
  while (data.outcome === "pending") {
    const stillRunning = () => unknown("the capture is still running; its key was kept for a retry", "pending", 200, data.commandId ?? null);
    if (left() <= 0) throw stillRunning();
    await sleep(Math.max(0, Math.min(pollMs, left())));
    if (left() <= 0) throw stillRunning();
    const polled = await bounded(signal => read(data.statusUrl, signal), callTime());
    // Unverified, or about another command: read again.
    if (isTransient(polled) || polled.body.data.commandId !== data.commandId) continue;
    if (polled.status !== 200) {
      const reason = polled.body?.error?.reason ?? `http-${polled.status}`;
      throw unknown(`the capture's status couldn't be read: ${reason}`, reason, polled.status, data.commandId ?? null);
    }
    data = polled.body.data;
  }
  return finished(data);
}

// One capture per item at a time: a second request while one is in flight
// joins it (same key, same promise), whatever stage it has reached.
const inFlight = new Map<string, Promise<unknown>>();

export function captureOnce<T>(itemId: string, start: () => Promise<T>): Promise<T> {
  const pending = inFlight.get(itemId);
  if (pending) return pending as Promise<T>;
  const run = start().finally(() => inFlight.delete(itemId));
  inFlight.set(itemId, run);
  return run;
}

// A capture whose task is posted and whose key is made: what a retry needs to
// resume the same request, and the command an answer named, once one did.
export type PreparedCapture = { taskId: string; key: string; commandId?: string | null; statusUrl?: string | null };

export type CaptureStore = {
  get: (id: string) => PreparedCapture | null;
  set: (id: string, capture: PreparedCapture) => void;
  delete: (id: string) => void;
};

export const memoryCaptureStore = (): CaptureStore => {
  const map = new Map<string, PreparedCapture>();
  return { get: id => map.get(id) ?? null, set: (id, c) => { map.set(id, c); }, delete: id => { map.delete(id); } };
};

const isPrepared = (v: any): v is PreparedCapture =>
  !!v && typeof v.taskId === "string" && typeof v.key === "string" && /^[A-Za-z0-9_:.-]{1,190}$/.test(v.key);

// Kept in localStorage, so a reload resumes the request too; in memory where
// there is none (or it refuses).
export const browserCaptureStore = (prefix = "gc:snap-capture:"): CaptureStore => {
  const fallback = memoryCaptureStore();
  const storage = (): Storage | null => {
    try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
  };
  return {
    // What setItem couldn't save is in memory, and newer than anything stored.
    get: id => {
      const kept = fallback.get(id);
      if (kept) return kept;
      const s = storage();
      if (!s) return null;
      try {
        const v = JSON.parse(s.getItem(prefix + id) ?? "null");
        return isPrepared(v) ? v : null;
      } catch { return null; }
    },
    set: (id, c) => {
      const s = storage();
      try {
        if (s) {
          s.setItem(prefix + id, JSON.stringify(c));
          fallback.delete(id);
          return;
        }
      } catch { /* full or refused */ }
      fallback.set(id, c);
    },
    delete: id => {
      try { storage()?.removeItem(prefix + id); } catch { /* refused */ }
      fallback.delete(id);
    },
  };
};

// One request for an item's capture, resumed while its outcome is unknown. A
// kept capture is sent again under its own key and task (the api answers the
// command that key names), without preparing a new one. The kept state goes
// only on a final answer: anything else (unanswered, timed out, still pending,
// an unexpected error) keeps it for the next request.
export async function captureWithResume(id: string, { store, prepare, run }: {
  store: CaptureStore;
  prepare: () => Promise<{ taskId: string; key: string }>;
  run: (capture: PreparedCapture, onCommand: (ref: CommandRef) => void) => Promise<SnapOutcome>;
}): Promise<SnapOutcome> {
  let capture = store.get(id);
  if (!capture) {
    capture = await prepare();
    store.set(id, capture);
  }
  const onCommand = (ref: CommandRef) => {
    capture = { ...capture!, commandId: ref.commandId ?? capture!.commandId ?? null, statusUrl: ref.statusUrl ?? capture!.statusUrl ?? null };
    store.set(id, capture);
  };
  try {
    const out = await run(capture, onCommand);
    store.delete(id);
    return out;
  } catch (e) {
    if (e instanceof SnapCommandError && !e.unknown) store.delete(id);
    throw e;
  }
}
