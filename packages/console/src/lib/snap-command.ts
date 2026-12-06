// L0013 captures as commands (C5d D3): the console's "Generate thumbnail" calls
// the api's POST /command directly, instead of compiling through the
// compile-to-command bridge.
//
// One capture is one idempotency key, `snap:<itemId>:<uuid>`, made when the
// user asks and reused for every retry of that request: a lost answer, a 429
// or a 5xx is sent again under the same key, and the api answers the command
// that key already names, so a retry never captures twice. A new click while a
// capture of the same item is in flight joins it rather than starting another.
// A new click after it finished is a deliberate new capture, with a new key.
//
// A pending command (another request owns it, or it's still running) is read
// again at its statusUrl until it finishes or the deadline passes. The api
// answers `{ commandId, outcome, result, statusUrl, failure? }`.

export type CommandAnswer = { status: number; body: any };
export type SnapOutcome = { commandId: string; outcome: string; result: string };

export class SnapCommandError extends Error {
  readonly reason: string;
  readonly status: number;
  readonly commandId: string | null;
  constructor(message: string, { reason, status, commandId = null }: { reason: string; status: number; commandId?: string | null }) {
    super(message);
    this.name = "SnapCommandError";
    this.reason = reason;
    this.status = status;
    this.commandId = commandId;
  }
}

// Only letters, digits and `_:.-`, at most 190 characters (the api's rule).
export const snapCommandKey = (itemId: string, uuid: string) => {
  const key = `snap:${itemId}:${uuid}`;
  if (!/^[A-Za-z0-9_:.-]{1,190}$/.test(key)) throw new Error(`not a valid capture key for item ${itemId}`);
  return key;
};

// Worth sending again under the same key: nothing answered, the answer was
// lost, or the api said to come back (429, 5xx).
export const isTransient = ({ status, body }: CommandAnswer) =>
  status === 0 || status === 429 || status >= 500 || (status === 200 && !body?.data);

type Deps = {
  send: (key: string) => Promise<CommandAnswer>;
  read: (statusUrl: string) => Promise<CommandAnswer>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  // How many times one request is sent (the first included), and the waits between them.
  attempts?: number;
  backoffMs?: (attempt: number) => number;
  pollMs?: number;
  deadlineMs?: number;
};

const done = (data: any): SnapOutcome => ({ commandId: data.commandId, outcome: data.outcome, result: data.result });

const finished = (data: any): SnapOutcome => {
  if (data.outcome === "completed") return done(data);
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
}: Deps): Promise<SnapOutcome> {
  const start = now();
  let answer: CommandAnswer = { status: 0, body: null };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    answer = await send(key);
    if (!isTransient(answer)) break;
    if (attempt < attempts) await sleep(backoffMs(attempt));
  }
  if (isTransient(answer)) {
    throw new SnapCommandError("the capture request went unanswered; its key was kept for a retry", { reason: answer.body?.error?.reason ?? "unavailable", status: answer.status });
  }
  if (answer.status !== 200) {
    const reason = answer.body?.error?.reason ?? `http-${answer.status}`;
    throw new SnapCommandError(`the capture was refused: ${reason}`, { reason, status: answer.status });
  }
  let data = answer.body.data;
  while (data.outcome === "pending") {
    if (now() - start > deadlineMs) {
      throw new SnapCommandError("the capture is still running", { reason: "pending", status: 200, commandId: data.commandId ?? null });
    }
    await sleep(pollMs);
    const polled = await read(data.statusUrl);
    if (isTransient(polled)) continue;
    if (polled.status !== 200) {
      const reason = polled.body?.error?.reason ?? `http-${polled.status}`;
      throw new SnapCommandError(`the capture's status couldn't be read: ${reason}`, { reason, status: polled.status, commandId: data.commandId ?? null });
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
