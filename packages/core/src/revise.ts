// The preparation behind MCP's create_item and update_item, ported from
// packages/mcp-server/src/tools.ts so every transport can share it (Phase 1).
// MCP keeps its own copy until Phase 3 moves it onto core; until then a
// baseline test checks the two produce the same generation job.
import type { WriteOrigin } from "./unviewed.js";
import { getItem, restoreItemVersion } from "./items.js";
import { listItemVersions } from "./versions.js";
import { getTask, readItemDataOrFail } from "./tasks.js";
import { compileRequestFailureOf, dataTimeoutError } from "./lib/task-api.js";
import { resolveAuth, type RequestCredentials } from "./auth.js";
import { startGeneration } from "./generation.js";
import { NotFoundError, ConflictError } from "./errors.js";

type HelpEntry = {
  user: string;
  help: { type?: "code"; text: string };
  type: "user";
  timestamp: string;
  taskId?: string;
};

export function parseHelp(helpJson: string | null | undefined): HelpEntry[] {
  if (!helpJson) return [];
  try {
    const parsed: unknown = JSON.parse(helpJson);
    return Array.isArray(parsed) ? parsed as HelpEntry[] : [];
  } catch {
    return [];
  }
}

export function buildContextualPrompt(help: HelpEntry[], newMessage: string): string {
  // If no meaningful history, just return the new message
  if (help.length < 1) return newMessage;

  let context = "Previous conversation:\n\n";
  const limitedHistory = help.slice(-6); // Last 6 messages (3 exchanges)

  for (const item of limitedHistory) {
    context += `User: ${item.user}\n`;
    if (item.taskId) {
      context += `Assistant: [Generated Graffiticode code]\n`;
    }
  }

  // NB: we deliberately do NOT inline the current source here. generateCode()
  // already receives it as the typed `currentSrc` argument, so embedding it in
  // the prompt text is redundant — and on the free-plan path it pushed the
  // prompt past the backend's 2000-char cap, failing every edit of a non-trivial
  // item. Keep the prompt to conversation history + the new request only.
  context += "\nNow, please address this new request:\n";
  return context + newMessage;
}

// A description that is really an item id or a pasted AST, not a request.
export function detectForwardedArtifact(description: string): string | null {
  const d = (description ?? "").trim();
  // A bare item-id token: one long alnum run, no spaces. A real request always has words.
  if (/^[A-Za-z0-9_-]{16,}$/.test(d)) {
    return "That looks like an item id, not content — item ids are opaque handles. Call get_spec(item_id) and pass its returned text (plus your intent framing) as the description.";
  }
  // A pasted AST node pool (get_item code/data), not a natural-language request.
  if (/"tag"\s*:/.test(d) && /"elts"\s*:/.test(d)) {
    return "That looks like a language-private artifact (an AST/data blob), not a request. Don't forward get_item output across languages — call get_spec(item_id) for a platform-neutral description and pass that instead.";
  }
  return null;
}

// How much of an item's compiled record travels with an update: the generator
// renders at most 6KB of it, so a little above that loses nothing it would use.
const MAX_CURRENT_DATA_CHARS = 8000;
// An edit must not wait long on a decoration.
const CURRENT_DATA_TIMEOUT_MS = 5_000;

function isErrorEnvelope(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (o.status !== "error") return false;
  const err = o.error as Record<string, unknown> | undefined;
  return !!err && typeof err === "object" && typeof err.code === "number";
}

function isErrorDataPayload(data: unknown): boolean {
  if (isErrorEnvelope(data)) return true;
  if (data && typeof data === "object") {
    return isErrorEnvelope((data as Record<string, unknown>).data);
  }
  return false;
}

// The item's compiled record, serialized, or null (app#154). null when there
// is nothing to read or nothing worth sending: no task, null data, a legacy
// error envelope, a record too large. A program's own diagnostics are data (a
// 200), so a broken program can still be edited. A request that failed
// throws, before any generation job or model call: a refusal, an outage, an
// unreadable or lost answer, a compile the language refused or lost, and no
// answer within CURRENT_DATA_TIMEOUT_MS, each a DataRequestError with the
// public fields.
async function currentDataFor(auth: any, taskId: string | null | undefined): Promise<string | null> {
  if (!taskId) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let data: unknown;
  try {
    data = await Promise.race([
      readItemDataOrFail({ auth, id: taskId }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(dataTimeoutError(CURRENT_DATA_TIMEOUT_MS / 1000)), CURRENT_DATA_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const failure = compileRequestFailureOf(data);
  if (failure) throw failure;
  if (data == null || isErrorDataPayload(data)) return null;
  const serialized = JSON.stringify(data);
  if (!serialized || serialized.length > MAX_CURRENT_DATA_CHARS) return null;
  return serialized;
}

// `origin: "external"` from transports outside the console (unviewed.ts).
type Hints = { client?: string; clientKind?: string; geoCountry?: string; origin?: WriteOrigin };

// create_item: a new item generated from a natural-language description.
export async function createFromDescription(
  ctx: RequestCredentials & Record<string, unknown>,
  { lang, description, name, siblingOf, client, clientKind, geoCountry, idempotency, origin }:
    { lang: string; description: string; name?: string; siblingOf?: string; idempotency?: unknown } & Hints,
  // `{ externalWrites: false }` from the in-process MCP backend only
  // (generation.ts startGeneration).
  trusted: { externalWrites?: false; internal?: boolean } = {},
) {
  const misuse = detectForwardedArtifact(description);
  if (misuse) throw new Error(misuse);
  return startGeneration(ctx, {
    lang: String(lang).replace(/^L/i, ""),
    name,
    siblingOf,
    client,
    origin,
    clientKind,
    geoCountry,
    prompt: description,
    modification: description,
    idempotency,
  }, trusted);
}

// update_item: a revision of an existing item. The prompt carries the
// conversation and the new request; the current source and compiled data travel
// as their own arguments.
export async function reviseItem(
  ctx: RequestCredentials & Record<string, unknown>,
  { itemId, modification, client, clientKind, geoCountry, idempotency, languages, origin }: { itemId: string; modification: string; idempotency?: unknown; languages?: string[] } & Hints,
  trusted: { externalWrites?: false; internal?: boolean } = {},
) {
  const auth = await resolveAuth(ctx);
  const item: any = await getItem({ auth, id: itemId, connectionFields: false });
  if (!item) throw new NotFoundError(`Item not found: ${itemId}`);
  // A caller allowed only some languages (a service skill) can't revise an
  // item in another; checked after access, so it reveals nothing about items
  // the caller can't read.
  const itemLang = String(item.lang ?? "").replace(/^L/i, "").padStart(4, "0");
  if (languages && !languages.map(l => l.replace(/^L/i, "").padStart(4, "0")).includes(itemLang)) {
    throw new ConflictError("item_language_mismatch", `Item ${itemId} is an L${itemLang} item; this can revise only ${languages.map(l => `L${l}`).join(", ")} items.`);
  }
  const currentSrc = item.taskId ? ((await getTask({ auth, id: item.taskId }))?.src ?? null) : null;
  const prompt = buildContextualPrompt(parseHelp(item.help), modification);
  const currentData = await currentDataFor(auth, item.taskId);
  const started = await startGeneration(ctx, {
    itemId,
    lang: item.lang,
    client,
    origin,
    clientKind,
    geoCountry,
    prompt,
    modification,
    currentSrc,
    currentData,
    baseTaskId: item.taskId ?? null,
    idempotency,
  }, trusted);
  // The version this revision replaces. The reservation is fenced on it (item_changed),
  // and the completion records it if it has no record, so it can be restored.
  return { ...started, previousVersion: item.taskId ?? null };
}

// update_item with restore_version: put an item back to one of its versions. No
// generation and no external write (items.ts restoreItemVersion).
export async function restoreItem(
  ctx: RequestCredentials & Record<string, unknown>,
  { itemId, version, client, origin }: { itemId: string; version: string; client?: string; origin?: WriteOrigin },
  trusted: { externalWrites?: false; internal?: boolean } = {},
) {
  const auth = await resolveAuth(ctx);
  return restoreItemVersion({ auth, itemId, version, client, origin }, trusted);
}

// get_item's versions: one item's history, for a caller who can read the item.
export async function itemVersions(ctx: RequestCredentials & Record<string, unknown>, { itemId, limit }: { itemId: string; limit?: number }) {
  const auth = await resolveAuth(ctx);
  return listItemVersions({ auth, itemId, limit });
}
