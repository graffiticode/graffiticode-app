// Moved from pages/api/resolvers.ts (Phase 1: untangle inside the console).
import { isRegisteredReason } from "./lib/failure-table.js";
import { generationReasonOf } from "./lib/generation-reasons.js";
import admin from "firebase-admin";
import { getApiTask } from "./lib/api.js";
import { generateCodeForRequest } from "./lib/code-generation/generate-for-request.js";
import { postTask } from "./lib/task-api.js";
import { backfillTokenUsageItemId } from "./lib/token-usage-service.js";
import { freePlanItemTtlMs } from "./lib/free-plan-context.js";
import { adoptWorkspace } from "./lib/workspace-adoption.js";
import { emitEvent, actor } from "./lib/funnel-events.js";
import { buildItemExpiredError } from "./lib/free-plan-quota.js";
import { FreePlanError } from "./lib/free-plan-context.js";
import { itemWriteFields } from "./lib/write-errors.js";
import { createPublication, deletePublication, PublicationError } from "./lib/publications.js";
import { isConnectableLang } from "./lib/connectable.js";
import { resolveCurrentConnection } from "./lib/current-connection.js";
import { db } from "./db.js";
import { assertCanAuthor, assertItemCreateAllowed, isExpiredForFreePlan, isItemVisibleToFreePlan } from "./access.js";
import { recordBillableItem } from "./billing.js";
import { freePlanClaimTokenFor, freePlanItemFields, freePlanTokens } from "./claims.js";
import type { AuthArg } from "./types.js";
import { buildVersionDoc, currentVersionDoc, defaultVersionSource, normalizeVersionSource, recordVersion, versionLangs, versionPath } from "./versions.js";
import { appendHelpEntry } from "./generation-jobs.js";
import type { VersionSource } from "./versions.js";
import { itemConnectionFields, writeThroughCurrentConnection } from "./writes.js";
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError, isAccessRefusal, requireFullAccount } from "./errors.js";
import { copyRespondentItem, shareRespondentItem } from "./respondent-copy.js";
import { randomUUID } from "crypto";
import { assertNoActiveGeneration, effectiveProtocol } from "./generation-protocol.js";
import { connectionIntent, connectionWriteGrant, processEffectsFor, recordConnectionWrite } from "./effects.js";
import {
  RespondentSessionRefused, assertCopyAllowed, commitGuard, gatherEvidence, isRespondentBound, refusal, respondentSessionsEnabled,
  taskHead, withoutRespondentSession, type TaskHead,
} from "./respondent-session.js";
import { nextContentRevision } from "./content-revision.js";
import { acceptCurrent, acceptanceOf, acceptanceWrites, keepsAcceptance, withoutAcceptance } from "./software-frames.js";
import {
  UNVIEWED_FIELD, UNMARKED_MARK, MARK_IDS, isExternalOrigin, isRenderableCopy, isUnmarked, unmarkSeqOf, readMarksFence,
  externalUnmarkWrites, newUnmarkedFields, markedCopyMark, manualMarkWrites,
  UnmarkDisabledError, type WriteOrigin,
} from "./marks.js";
import { recoveryOf } from "./lib/public-error.js";

// An item's structured generation failure (error handling 3a), as stored by
// generation-jobs.ts, checked field by field. Older items, which have only
// generationError, read as null. `reason` (step 4d) is the registered reason
// its code means: as stored when it is registered, else from the code, so a
// failure stored before 4d reads the same (lib/generation-reasons.ts).
const storedGenerationFailure = (value: unknown) => {
  if (!value || typeof value !== "object") return null;
  const v = value as { code?: unknown; retryable?: unknown; message?: unknown; recovery?: unknown; reason?: unknown };
  if (typeof v.code !== "string" || typeof v.retryable !== "boolean") return null;
  const reason = isRegisteredReason(v.reason) ? v.reason : generationReasonOf(v.code);
  return { code: v.code, retryable: v.retryable, message: typeof v.message === "string" ? v.message : null, recovery: recoveryOf(v.recovery), reason };
};

// A new item document before it has content. Shared by createItem and the v2
// generation reservation, which writes the shell inside its transaction.
export function newItemDoc({ auth, id, lang, name, mark, help, isPublic, client, upstreamLangs, timestamp }: {
  auth: AuthArg; id: string; lang: string; name?: string; mark?: number; help?: string; isPublic?: boolean;
  client?: string; upstreamLangs?: string[]; timestamp: number;
}): Record<string, any> {
  const item: Record<string, any> = {
    id,
    name: name || "unnamed",
    lang,
    mark: mark || 1, // Default to mark 1 if not provided
    help: help || "[]",
    isPublic: isPublic || false,
    client: client || 'console', // Default to 'console' if not provided
    upstreamLangs: Array.isArray(upstreamLangs) ? upstreamLangs : [],
    created: timestamp,
    updated: timestamp,
  };
  if (auth.freePlan) {
    Object.assign(item, freePlanItemFields(auth, timestamp));
  }
  return item;
}

// The Copy menu's copy of `sourceItemId`, if that item is a survey response: a fresh copy
// (respondent-copy.ts), or a refusal. Null only once the item is established to be ordinary, which
// is then copied as before. Decided from the caller's own item: its label, and its canonical
// task. A source that isn't available (missing, not the caller's to see) is refused, never
// taken as ordinary. A copy must carry the task the menu saw (`taskId`); none, or another, is
// refused, as is a survey response with no program.
async function copyIfSurveyResponse({ auth, sourceItemId, taskId, name }: { auth: AuthArg; sourceItemId: string; taskId?: string; name?: string }) {
  const source = (await db().doc(`users/${auth.uid}/items/${sourceItemId}`).get()).data();
  if (!source || !isItemVisibleToFreePlan(source, auth, { byId: true })) throw new NotFoundError("Item not found");
  let survey: boolean;
  if (typeof source.taskId === "string" && source.taskId) {
    try {
      await assertCopyAllowed({ label: source.lang, taskId: source.taskId, auth });
      survey = false;
    } catch (err) {
      if (!(err instanceof RespondentSessionRefused) || err.reason !== "respondent-session-copy-unsupported") throw err;
      survey = true;
    }
  } else {
    survey = isRespondentBound(source.lang);
  }
  if (!survey) return null;
  const copied = await copyRespondentItem({ auth, itemId: sourceItemId, name, expectedTaskId: typeof taskId === "string" && taskId ? taskId : null });
  const created = await getItem({ auth, id: copied.id });
  if (!created) throw new NotFoundError("Item not found");
  return created;
}

export async function createItem({
  auth,
  lang,
  name,
  taskId,
  mark,
  help,
  isPublic,
  client,
  upstreamLangs,
  source,
  label,
  sourceItemId,
  origin,
}: {
  auth: AuthArg;
  // "external" when the create came from outside the console (MCP, OpenAPI). The
  // item then arrives unmarked (marks.ts). Never derived from `client`.
  origin?: WriteOrigin;
  lang: string;
  name?: string;
  taskId?: string;
  // The caller's item being copied, when this is the Copy menu: a survey response's copy is a
  // fresh one made from that item (respondent-copy.ts), never a copy of its program.
  sourceItemId?: string;
  mark?: number;
  help?: string;
  isPublic?: boolean;
  client?: string;
  upstreamLangs?: string[];
  // Provenance for the version record written on taskId change. Best-effort:
  // defaults to the client tag when the caller doesn't know.
  source?: VersionSource;
  label?: string;
}) {
  try {
    // Gate item creation against the account's item budget BEFORE spending any
    // generation compute. Free tiers hard-cap; paid tiers block only past a
    // customer-set overage cap.
    //
    // Anonymous free-plan callers run the SAME gate: the trial account is a real
    // account with a real subscription, and auth.uid already resolves to it, so
    // its plan allowance is the trial's monthly budget. Move that account
    // between tiers and the cap follows with no code change. It carries an
    // overageLimitItems of 0, which turns the paid-tier branch into a hard cap.
    // A supplied task or source item is the Copy menu (or an import of one).
    await assertItemCreateAllowed(auth, lang, sourceItemId || taskId ? "copy" : "create");
    // A respondent-bound item's program must carry its own new id as its session, which a
    // program written before the item existed can't: a supplied task (the Copy menu) is a
    // copy, and copies aren't supported yet (respondent-session.ts). Decided by the task's own
    // language, not only the label it is given.
    // The Copy menu names the item it copies. A survey response's copy (RESPONDENT_SESSIONS on)
    // is a fresh one made from that item, decided from the item itself before anything else can
    // run (a template is never made in its place), and requires the task the menu saw.
    if (typeof sourceItemId === "string" && sourceItemId && respondentSessionsEnabled()) {
      const copied = await copyIfSurveyResponse({ auth, sourceItemId, taskId, name });
      if (copied) return copied;
    }
    const suppliedTask = Boolean(taskId);
    if (suppliedTask) await assertCopyAllowed({ label: lang, taskId, auth });

    // Generate a unique ID for the item
    const itemRef = db().collection(`users/${auth.uid}/items`).doc();
    const id = itemRef.id;
    // If no name provided, use "unnamed"
    if (!name) {
      name = "unnamed";
    }
    // If no taskId provided, create a minimal template task
    let generatedHelp = help || "[]";
    let generatedRid: string | undefined;
    // The template's head language, as generation posted it (respondent-session.ts).
    let generatedLang: string | undefined;
    if (!taskId) {
      const result = await generateCodeForRequest({
        auth,
        prompt: "Create a minimal starting template",
        language: lang,
        options: {},
        currentSrc: null,
        itemId: id,
      });
      generatedRid = result.rid;
      generatedLang = result.language;
      taskId = result.taskId;
      if (!taskId) {
        // If generation returned errors (e.g., out-of-scope), surface them to the user
        if (result.errors && result.errors.length > 0) {
          throw new Error(result.errors[0].message);
        }
        throw new Error("Failed to generate template task");
      }
    }
    // Persist the parsed AST on the item doc so that getItem/getItems can
    // lazily re-post the task under the current uid if the taskId is ever null
    // (shareItem and the trial-claim flow both rely on this).
    let code: any = null;
    if (taskId) {
      try {
        const apiTask = await getApiTask({ id: taskId, auth });
        const taskData = apiTask?.[0] || apiTask;
        code = taskData?.code ?? null;
      } catch (err) {
        console.error("createItem(): failed to fetch code for item", id, err);
      }
    }

    const timestamp = Date.now();
    const item = newItemDoc({ auth, id, lang, name, mark, help: generatedHelp, isPublic, client, upstreamLangs, timestamp });
    if (taskId) item.taskId = taskId;
    // An external create arrives unmarked; a request for mark 6 is the user's own
    // (New Item under the unmarked filter). Either way the write reads the fence in
    // its transaction (marks.ts).
    const externalCreate = Boolean(taskId) && isExternalOrigin(origin);
    const mayUnmark = externalCreate || Number(item.mark) === UNMARKED_MARK;
    const applyMarks = async (tx: FirebaseFirestore.Transaction) => {
      if (!mayUnmark) return;
      const fenceOn = await readMarksFence(tx);
      if (externalCreate) {
        Object.assign(item, newUnmarkedFields(fenceOn, item.mark));
      } else {
        if (!fenceOn) throw new UnmarkDisabledError();
        Object.assign(item, { mark: UNMARKED_MARK, unmarkSeq: 1, unmarkSource: "user", [UNVIEWED_FIELD]: true });
      }
    };
    if (code !== null) {
      item.code = code;
    }
    // v2: the connection write is an intent committed with the item (see updateItem).
    const saveId = taskId && (await effectiveProtocol()).effective >= 2 ? `save-${randomUUID()}` : null;
    // Use merge: true so the tokenUsage that was accumulated during generation is preserved
    if (!suppliedTask && taskId && respondentSessionsEnabled() && (isRespondentBound(lang) || isRespondentBound(generatedLang))) {
      // The template was folded with this id; the commit reads the document and checks the
      // program carries it, establishing the item's session in the same write.
      const connection = saveId ? await connectionIntent(auth, lang, code) : null;
      const effectGrant = saveId ? await connectionWriteGrant(auth, { sourceId: saveId, taskId, connection }, timestamp) : null;
      await db().runTransaction(async (tx) => {
        const fresh = (await tx.get(itemRef)).data() ?? null;
        await applyMarks(tx);
        Object.assign(item, commitGuard({ item: fresh, itemId: id, label: lang, canonical: generatedLang, code: item.code ?? null }));
        tx.set(itemRef, item, { merge: true });
        if (saveId) recordConnectionWrite(tx, { sourceId: saveId, uid: auth.uid, itemId: id, taskId, lang, connection, effectGrant, now: timestamp });
      });
    } else if (saveId) {
      const connection = await connectionIntent(auth, lang, code);
      const effectGrant = await connectionWriteGrant(auth, { sourceId: saveId, taskId, connection }, timestamp);
      await db().runTransaction(async (tx) => {
        await applyMarks(tx);
        tx.set(itemRef, item, { merge: true });
        recordConnectionWrite(tx, { sourceId: saveId, uid: auth.uid, itemId: id, taskId, lang, connection, effectGrant, now: timestamp });
      });
    } else if (mayUnmark) {
      await db().runTransaction(async (tx) => {
        await applyMarks(tx);
        tx.set(itemRef, item, { merge: true });
      });
    } else {
      await itemRef.set(item, { merge: true });
    }
    // An item that keeps an acceptance log: verify its first revision and accept it
    // if it compiles (software-frames.ts). Never fatal to the create.
    if (taskId && keepsAcceptance(item.lang)) await acceptCurrent(auth, id, taskId);

    // Backfill token usage docs that were written with itemId: null (deferred generation).
    // On the generation path, all docs have itemId set, so this is a no-op; it covers
    // other paths and provides safety against async late arrivals (e.g., judgeCode).
    if (generatedRid) {
      await backfillTokenUsageItemId({ auth, rid: generatedRid, itemId: id });
    }

    if (taskId) {
      const resolvedSource = normalizeVersionSource(source) ?? defaultVersionSource(item.client);
      await recordVersion({
        auth,
        itemId: id,
        taskId,
        lang,
        upstreamLangs: item.upstreamLangs,
        name,
        mark: item.mark,
        client: item.client,
        source: resolvedSource,
        label,
        createdAt: timestamp,
      });
      // First successful compile of a distinct item — count it for billing.
      await recordBillableItem({
        auth,
        itemId: id,
        taskId,
        lang,
        client: item.client,
        source: resolvedSource,
      });
      if (saveId) {
        await processEffectsFor(saveId, { token: auth.token });
        const stored = (await itemRef.get()).data()?.lastWrite;
        if (stored) item.lastWrite = stored;
      } else {
        const lastWrite = await writeThroughCurrentConnection({ auth, itemId: id, lang, taskId, code });
        if (lastWrite) item.lastWrite = lastWrite;
      }
    }
    return {
      ...item,
      created: String(timestamp),
      updated: String(timestamp),
      ...(await itemConnectionFields(auth, item)),
      ...(await freePlanTokens(auth)),
    };
  } catch (error) {
    // The fence's refusal is a typed CONFLICT the caller acts on: passed through as is.
    if (error instanceof UnmarkDisabledError) throw error;
    // So is a Free account's refusal (plan_free / access_unverified).
    if (isAccessRefusal(error)) throw error;
    console.error("createItem()", "ERROR", error);
    // Message and type are unchanged — callers and MCP error rendering both read
    // `.message`. `cause` is attached so a caller can still tell a quota refusal
    // from a genuine failure, which the workspace registry needs to record the
    // first attempt's outcome as "wall" rather than "error".
    const wrapped = new Error(`Failed to create item: ${error.message}`);
    (wrapped as Error & { cause?: unknown }).cause = error;
    // A survey response's refusal keeps its reason (extensions.conflictReason), so the Copy menu
    // can tell it apart from a failure and show it.
    if (error instanceof RespondentSessionRefused) (wrapped as Error & { extensions?: unknown }).extensions = error.extensions;
    throw wrapped;
  }
}

// The console's conditional save, as committed: kept on the item as `lastClientSave`
// (only the latest; the console sends one save per item at a time). Writes by other
// producers never touch it, so a retry finds it even after the item has moved on.
type SaveReceipt = { id: string; revision: number; taskId: string | null; updated: number | null };

// A conditional save built on a revision that is no longer the item's.
export class StaleRevisionError extends ConflictError {
  constructor(currentRevision: number, currentTaskId: string | null) {
    super("stale-revision", "This item changed since your edit was made.");
    Object.assign(this.extensions, { currentRevision, currentTaskId });
  }
}

// What a conditional save reports: what it committed, and the item's head now. The two
// differ when another writer committed after it.
function saveResultFields(receipt: SaveReceipt, data: any) {
  return {
    savedRevision: receipt.revision,
    savedTaskId: receipt.taskId,
    savedUpdated: receipt.updated == null ? null : String(receipt.updated),
    headRevision: data?.contentRevision ?? 0,
    headTaskId: data?.taskId ?? null,
  };
}

// A retry of a conditional save that already committed: no writes, the receipt and
// the current head.
async function saveReceiptResponse(auth: AuthArg, id: string, receipt: SaveReceipt, data: any) {
  return {
    id,
    ...data,
    created: String(data.created),
    updated: String(data.updated),
    ...(await itemConnectionFields(auth, data)),
    ...(await freePlanTokens(auth)),
    ...saveResultFields(receipt, data),
  };
}

export async function updateItem({
  auth,
  id,
  name,
  taskId,
  mark,
  help,
  isPublic,
  client,
  upstreamLangs,
  lang,
  source,
  label,
  onRenderable,
  taskCode,
  origin,
  clientSaveId,
  baseRevision,
}: {
  auth: AuthArg;
  id: string;
  // "external" when the write came from outside the console (MCP, OpenAPI): a content
  // change then unmarks the item (marks.ts). Never derived from `client`.
  origin?: WriteOrigin;
  // The console's conditional save (its per-item save queue). `clientSaveId` names one
  // draft and is the same on every retry of it; `baseRevision` is the contentRevision the
  // draft was built on. With them the save is idempotent (a retry of a committed save
  // returns its receipt and writes nothing) and conditional (a save built on an older
  // revision is refused with ConflictError "stale-revision"). See conditionalSave below.
  clientSaveId?: string;
  baseRevision?: number;
  name?: string;
  taskId?: string;
  mark?: number;
  help?: string;
  isPublic?: boolean;
  client?: string;
  upstreamLangs?: string[];
  // Server/worker-internal: the corrected head language when the pre-flight scope gate
  // re-routed away from the client's pick. NOT a client-facing relabel.
  lang?: string;
  // Provenance for the version record written when taskId changes.
  source?: VersionSource;
  label?: string;
  /**
   * Called the moment the item is RENDERABLE — immediately after the taskId write
   * lands, before the re-read and the version/billing records.
   *
   * It exists for the generation worker. Measured on L0000 "multiply 10 and 21"
   * (console 07ecc7b): of the 773ms between `item_generation_timing` and the item
   * reading "ready", 308ms was bookkeeping and 24ms was a re-read — work no viewer
   * waits on, all of it landing BEFORE the status flip. The item was fully
   * renderable a third of a second before anyone could see it.
   *
   * Deliberately NOT "move the writes off the request". They still run, still
   * awaited, still before the worker returns 200 — so nothing becomes lossier and
   * the billing row cannot be dropped by a process that dies in a new window. Only
   * the announcement moves.
   *
   * Throwing here would abandon those writes, so it is caught and logged: a failed
   * status flip must not cost the version and billing records.
   */
  onRenderable?: () => Promise<void>;
  /**
   * The task's AST, when the caller already has it.
   *
   * Supplying it skips the `GET /task` round trip below, which exists only to read
   * this same value back so getItem/getItems can lazily re-post the task under a
   * new owner. The generation worker posted it moments earlier, so fetching it
   * again cost 229-369ms of the time before an item reads "ready" — 66% of what
   * remained after the announcement move.
   *
   * Verified byte-identical through post -> fetch on 2026-09-05, 7/7 across seven
   * dialects at 282 to 103,424 chars. Omitted by every other caller, which keeps
   * the fetch.
   */
  taskCode?: unknown;
}) {
  // Step timings for the one caller that waits on them: the generation worker,
  // whose whole post-generation path is round trips (see generate-job.ts). Logged
  // only when the taskId actually changes, which is the create/update path.
  const tUpdateItem = Date.now();
  let tApiTask = 0;
  let apiTaskMs = 0;
  let readMs = 0;
  let writeMs = 0;
  let rereadMs = 0;
  let versionMs = 0;
  try {
    const itemRef = db().doc(`users/${auth.uid}/items/${id}`);
    const tRead = Date.now();
    const itemDoc = await itemRef.get();
    readMs = Date.now() - tRead;
    if (!itemDoc.exists) {
      throw new Error("Item not found");
    }
    const itemData = itemDoc.data();
    // By-id update: the item id is the capability, so a stateless client can refine an
    // item it created under a now-expired MCP session. Listing stays session-gated.
    if (!isItemVisibleToFreePlan(itemData, auth, { byId: true })) {
      if (isExpiredForFreePlan(itemData, auth)) throw buildItemExpiredError();
      throw new Error("Item not found");
    }
    // This is a mutation on an existing item, so the item's workspace wins over
    // whatever ephemeral session the request arrived on.
    adoptWorkspace(auth, itemData);
    const conditional = typeof clientSaveId === "string" && clientSaveId !== "";
    // Autosaves carry content only. Shipped consoles still send the item's name,
    // mark and visibility with them (a conditional save in release rmxi1al8h; help
    // together with mark before it), and a queued one could restore a stale value
    // over an Unmark, a rename or a visibility change. Explicit metadata actions send
    // one field at a time, and MCP never sends mark.
    if (conditional || (help !== undefined && mark !== undefined)) {
      name = undefined;
      mark = undefined;
      isPublic = undefined;
      client = undefined;
    }
    if (mark !== undefined && !MARK_IDS.includes(Number(mark))) throw new InvalidInputError(`Unknown mark: ${mark}`);
    // A conditional save that already committed answers from its receipt before any
    // check that only matters to a new write: its response may have been lost, and
    // since then another writer may have moved the item on or started a generation.
    if (conditional && itemData.lastClientSave?.id === clientSaveId) {
      return await saveReceiptResponse(auth, id, itemData.lastClientSave, itemData);
    }
    // A Free account may rename, mark and publish (isPublic: the saved version)
    // but not change content.
    const changesContent = (taskId !== undefined && taskId !== itemData.taskId) ||
      (help !== undefined && help !== itemData.help);
    if (changesContent) await assertCanAuthor(auth, "edit");
    // A content change may not write around a running v2 generation (checked
    // again in the write's transaction below). A conditional save checks only there,
    // after its receipt.
    if (!conditional && taskId !== undefined && taskId !== itemData.taskId) assertNoActiveGeneration(itemData);
    if (auth.freePlan && isPublic) {
      throw new Error("Free plan items cannot be made public.");
    }
    const updates: any = {};
    if (name !== undefined) updates.name = name;
    // With respondent sessions on, a new program is checked against its canonical task (its
    // head's language and program, read from the api) and, for an item whose session isn't
    // established, the evidence of its current task (respondent-session.ts).
    let canonical: TaskHead | null = null;
    let evidence: TaskHead | null = null;
    if (taskId !== undefined && taskId !== itemData.taskId && respondentSessionsEnabled()) {
      try {
        canonical = await taskHead(taskId, auth);
      } catch (err) {
        console.error("updateItem(): failed to read the task's head for item", id, err);
      }
      evidence = await gatherEvidence(itemData, auth);
    }
    if (taskId !== undefined) {
      updates.taskId = taskId;
      // Refresh the persisted AST so the lazy-repost in getItem/getItems can
      // recreate the task under a new owner (claim, share). createItem already
      // does this; updateItem must too whenever taskId changes.
      if (taskId !== itemData.taskId) {
        try {
          if (canonical?.code !== undefined && canonical?.code !== null) {
            updates.code = canonical.code;
          } else if (taskCode !== undefined && taskCode !== null) {
            // Already in hand — see the taskCode parameter.
            updates.code = taskCode;
          } else {
            tApiTask = Date.now();
            const apiTask = await getApiTask({ id: taskId, auth });
            apiTaskMs = Date.now() - tApiTask;
            const taskData = apiTask?.[0] || apiTask;
            const code = taskData?.code;
            if (code !== undefined && code !== null) {
              updates.code = code;
            }
          }
        } catch (err) {
          console.error("updateItem(): failed to refresh code for item", id, err);
        }
      }
    }
    // The mark is written in its own transaction below (manualMarkWrites).
    if (client !== undefined) updates.client = client;
    if (lang !== undefined) updates.lang = lang;
    if (help !== undefined) updates.help = help;
    if (upstreamLangs !== undefined && Array.isArray(upstreamLangs)) {
      updates.upstreamLangs = upstreamLangs;
    }
    if (isPublic !== undefined) {
      // An item written through a connection is shared by a publication, not
      // by its task alone: viewers see the publisher's stored result, signed
      // under the publication's authority. It is made through the current
      // connection and keeps that connection (publicationConnectionId) when the
      // current one later changes. Making it private withdraws it.
      const publishLang = lang ?? itemData.lang;
      if (isPublic && !itemData.publicationId && !auth.freePlan && isConnectableLang(publishLang)) {
        const itemTaskId = taskId || itemData.taskId;
        let publishVia: string | null;
        try {
          publishVia = (await resolveCurrentConnection({ auth, lang: publishLang }))?.connectionId ?? null;
        } catch (err) {
          throw new Error(`Cannot publish this item: could not look up your connections (${err?.message ?? err})`);
        }
        if (publishVia) {
          // The gateway publishes only a version with a stored result through
          // that connection. Write it first: a no-op when this version already
          // went through (same idempotency key), and needed when the program
          // changes in this same call or predates saves that write.
          await writeThroughCurrentConnection({ auth, itemId: id, lang: publishLang, taskId: itemTaskId });
          try {
            updates.publicationId = await createPublication({
              authToken: auth.token, taskId: itemTaskId, connectionId: publishVia,
            });
            // The version it shows. It stays put when the program changes; the
            // owner republishes deliberately (republishItem).
            updates.publishedTaskId = itemTaskId;
            updates.publicationConnectionId = publishVia;
          } catch (err) {
            if (err instanceof PublicationError) {
              throw new Error(`Cannot publish this item: ${err.message}`);
            }
            throw err;
          }
        }
      } else if (!isPublic && itemData.publicationId) {
        try {
          await deletePublication({ authToken: auth.token, publicationId: itemData.publicationId });
        } catch (err) {
          // Already gone (unpublished elsewhere, or its connection deleted) is
          // the outcome we want; anything else keeps the item public.
          if (!(err instanceof PublicationError && err.status === 403 && /publication-not-found/.test(err.message))) {
            throw err;
          }
        }
        updates.publicationId = admin.firestore.FieldValue.delete();
        updates.publishedTaskId = admin.firestore.FieldValue.delete();
        updates.publicationConnectionId = admin.firestore.FieldValue.delete();
      }
      if (isPublic) {
        // Make every task segment public BEFORE marking the item public, so a
        // failure leaves the item private (no local/API drift). A composition's
        // taskId is `head+up1+up2…`; getApiTask returns one entry per segment.
        // Re-posting each segment's {lang, code} with isPublic flips acls.public
        // on the existing task (postTask deletes Authorization but keeps the
        // persistent storage-type header). Each segment has its own lang.
        const itemTaskId = taskId || itemData.taskId;
        if (itemTaskId) {
          const apiTask = await getApiTask({ id: itemTaskId, auth });
          const segments = Array.isArray(apiTask) ? apiTask : [apiTask];
          await Promise.all(segments.map(({ lang, code }) =>
            postTask({ auth, task: { lang, code }, ephemeral: false, isPublic: true })
          ));
        }
      }
      updates.isPublic = isPublic;
    }
    // Only bump the `updated` timestamp when the taskId actually changes —
    // that's the canonical "content changed" signal. Metadata edits (mark,
    // name, isPublic, etc.) and selection-driven no-op writes shouldn't
    // make an item look freshly modified.
    const taskIdChanged = taskId !== undefined && taskId !== itemData.taskId;
    if (taskIdChanged) {
      updates.updated = Date.now();
    }
    if (auth.freePlan) {
      const ttlBase = updates.updated || itemData.updated || Date.now();
      updates.expiresAt = ttlBase + freePlanItemTtlMs();
    }
    // Under generation protocol v2 a save's connection write is an outbox
    // intent, committed with the content and carried out right after
    // (effects.ts), instead of a write that a crash between the two could lose.
    const saveId = taskIdChanged && (await effectiveProtocol()).effective >= 2 ? `save-${randomUUID()}` : null;
    const saveConnection = saveId ? await connectionIntent(auth, updates.lang ?? itemData.lang, updates.code) : null;
    const saveAt = Date.now();
    const saveGrant = saveId ? await connectionWriteGrant(auth, { sourceId: saveId, taskId: taskId!, connection: saveConnection }, saveAt) : null;
    const tWrite = Date.now();
    // The console's conditional save commits in one transaction: content or not, the
    // receipt, its version record and its connection intent with it.
    let saved: SaveReceipt | null = null;
    if (conditional) {
      const outcome = await db().runTransaction(async (tx) => {
        const fresh = (await tx.get(itemRef)).data();
        if (!fresh) throw new Error("Item not found");
        // A duplicate request may have committed between the early lookup and now.
        if (fresh.lastClientSave?.id === clientSaveId) return { receipt: fresh.lastClientSave as SaveReceipt };
        const contentChange = taskId !== undefined && taskId !== fresh.taskId;
        if (contentChange) assertNoActiveGeneration(fresh);
        const head = fresh.contentRevision ?? 0;
        if (typeof baseRevision === "number" && head !== baseRevision) {
          throw new StaleRevisionError(head, fresh.taskId ?? null);
        }
        // All reads before any write: the version record this content becomes, and
        // the marks fence when the write could unmark.
        const versionRef = contentChange ? db().doc(versionPath(auth.uid, id, taskId!)) : null;
        const versionSnap = versionRef ? await tx.get(versionRef) : null;
        const externalChange = contentChange && isExternalOrigin(origin);
        const fenceOn = externalChange ? await readMarksFence(tx) : true;
        const writes: Record<string, any> = { ...updates };
        if (contentChange && writes.updated === undefined) writes.updated = Date.now();
        if (contentChange && respondentSessionsEnabled()) {
          Object.assign(writes, commitGuard({
            item: fresh, itemId: id, label: writes.lang ?? fresh.lang, canonical: canonical?.lang, code: canonical?.code, evidence,
          }));
        }
        if (externalChange) Object.assign(writes, externalUnmarkWrites(fresh, fenceOn));
        const receipt: SaveReceipt = {
          id: clientSaveId!,
          revision: contentChange ? head + 1 : head,
          taskId: contentChange ? taskId! : (fresh.taskId ?? null),
          updated: contentChange ? writes.updated : (fresh.updated ?? null),
        };
        writes.lastClientSave = receipt;
        if (contentChange) Object.assign(writes, nextContentRevision());
        tx.update(itemRef, writes);
        if (contentChange) {
          if (versionSnap?.exists) {
            tx.update(versionRef!, { lastSeenAt: writes.updated });
          } else {
            const resolvedSource = normalizeVersionSource(source) ?? defaultVersionSource(fresh.client);
            const after = { ...fresh, ...writes };
            tx.create(versionRef!, buildVersionDoc({
              auth, itemId: id, taskId: taskId!, lang: after.lang, upstreamLangs: after.upstreamLangs, name: after.name,
              mark: after.mark, client: after.client, source: resolvedSource, label, createdAt: writes.updated,
            }));
          }
          if (saveId) {
            recordConnectionWrite(tx, {
              sourceId: saveId, uid: auth.uid, itemId: id, taskId: taskId!, lang: writes.lang ?? fresh.lang, connection: saveConnection, effectGrant: saveGrant, now: saveAt,
            });
          }
        }
        return { receipt, committed: true };
      });
      if (!("committed" in outcome)) {
        // Committed by a duplicate request: answer as a retry would.
        return await saveReceiptResponse(auth, id, outcome.receipt, (await itemRef.get()).data());
      }
      saved = outcome.receipt;
    } else if (taskIdChanged) {
      // Content changes commit only if no v2 job owns the item.
      await db().runTransaction(async (tx) => {
        const fresh = (await tx.get(itemRef)).data();
        const fenceOn = isExternalOrigin(origin) ? await readMarksFence(tx) : true;
        assertNoActiveGeneration(fresh);
        // A respondent-bound program carries the item's session, as this transaction reads
        // it (respondent-session.ts); a refusal writes nothing.
        if (respondentSessionsEnabled()) {
          Object.assign(updates, commitGuard({
            item: fresh, itemId: id, label: updates.lang ?? fresh?.lang, canonical: canonical?.lang, code: canonical?.code, evidence,
          }));
        }
        tx.update(itemRef, {
          ...updates,
          ...nextContentRevision(),
          ...(isExternalOrigin(origin) ? externalUnmarkWrites(fresh, fenceOn) : {}),
        });
        if (saveId) {
          recordConnectionWrite(tx, {
            sourceId: saveId, uid: auth.uid, itemId: id, taskId: taskId!, lang: updates.lang ?? itemData.lang, connection: saveConnection, effectGrant: saveGrant, now: saveAt,
          });
        }
      });
    } else if (Object.keys(updates).length === 0) {
      // Nothing but (possibly) the mark, written below.
    } else if (respondentSessionsEnabled() && isRespondentBound(itemData.lang)) {
      // A respondent-bound item's update lands only on the version checked, else it is
      // refused unchanged.
      try {
        await itemRef.update(updates, { lastUpdateTime: itemDoc.updateTime });
      } catch (err: any) {
        if (err?.code === 9 || /FAILED_PRECONDITION/i.test(String(err?.message))) throw refusal("respondent-session-changed");
        throw err;
      }
    } else {
      await itemRef.update(updates);
    }
    // The user's own mark change, in a transaction: Unmark increments the item's
    // unmarkSeq and reads the marks fence (marks.ts manualMarkWrites).
    if (mark !== undefined) {
      await db().runTransaction(async (tx) => {
        const fresh = (await tx.get(itemRef)).data();
        if (!fresh) throw new Error("Item not found");
        const fenceOn = Number(mark) === UNMARKED_MARK ? await readMarksFence(tx) : true;
        const writes = manualMarkWrites(fresh, Number(mark), fenceOn);
        if (Object.keys(writes).length > 0) tx.update(itemRef, writes);
      });
    }
    writeMs = Date.now() - tWrite;
    // The item now has its taskId: renderable. Announce before the bookkeeping.
    let renderableMs = 0;
    if (onRenderable && taskId !== undefined) {
      const tHook = Date.now();
      try {
        await onRenderable();
      } catch (err) {
        console.error("updateItem(): onRenderable failed for item", id, err);
      }
      renderableMs = Date.now() - tHook;
    }
    // A new program version writes through the current connection. After the
    // announcement, so renderability never waits on the external write; before
    // the re-read, so the returned item carries its lastWrite.
    let writeThroughMs = 0;
    if (taskIdChanged) {
      const tWriteThrough = Date.now();
      if (saveId) {
        await processEffectsFor(saveId, { token: auth.token });
      } else {
        // updates.code is this version's program (absent when it could not be
        // fetched: then no skip is recorded rather than one judged on stale code).
        await writeThroughCurrentConnection({ auth, itemId: id, lang: updates.lang ?? itemData.lang, taskId, code: updates.code });
      }
      writeThroughMs = Date.now() - tWriteThrough;
    }
    // An item that keeps an acceptance log: the save is committed; verify the new
    // revision and accept it if it compiles (software-frames.ts). Awaited, never
    // fatal to the save.
    if (taskIdChanged && keepsAcceptance(updates.lang ?? itemData.lang)) await acceptCurrent(auth, id, taskId);
    // Re-reads the document that was just written, to build the return value.
    // The generation worker discards that return value entirely.
    const tReread = Date.now();
    const updatedDoc = await itemRef.get();
    rereadMs = Date.now() - tReread;
    const data = updatedDoc.data();
    // A changed taskId IS a new version — the one signal every producer (chat,
    // direct editor edit, generation worker, MCP) funnels through.
    if (taskIdChanged) {
      versionMs = Date.now();
      const resolvedSource = normalizeVersionSource(source) ?? defaultVersionSource(data.client);
      // A conditional save committed its version record with the item.
      if (!saved) await recordVersion({
        auth,
        itemId: id,
        taskId,
        lang: data.lang,
        upstreamLangs: data.upstreamLangs,
        name: data.name,
        mark: data.mark,
        client: data.client,
        source: resolvedSource,
        label,
        createdAt: updates.updated,
      });
      // Bill only the no-taskId -> first-taskId transition (the async console/MCP
      // create landing its first artifact). Later taskId -> taskId changes are
      // revisions and must not be counted; recordBillableItem's `billed` guard is
      // a second line of defense.
      if (!itemData.taskId) {
        await recordBillableItem({
          auth,
          itemId: id,
          taskId,
          lang: data.lang,
          client: data.client,
          source: resolvedSource,
        });
      } else {
        // A real taskId -> taskId change: the content actually moved. Not
        // billable, but it is the edit signal the digest reports as depth.
        emitEvent("item_updated", {
          ...actor(auth),
          lang: data.lang,
          app: data.client ?? "console",
          source: resolvedSource,
        });
        if (auth.freePlan) {
          // This is a revision against the trial budget. Counting the successful
          // change rather than the attempt means a generation that failed to
          // compile doesn't burn one of only a handful of revisions — runaway
          // retries are bounded by the burst limiter instead.
          await itemRef.update({
            trialRevisions: admin.firestore.FieldValue.increment(1),
          });
        }
      }
    }
    if (taskIdChanged) {
      console.log(
        `[updateItem] id=${id} read=${readMs} apiTask=${apiTaskMs} write=${writeMs} ` +
          `reread=${rereadMs} onRenderable=${renderableMs} writeThrough=${writeThroughMs} ` +
          `bookkeeping=${versionMs ? Date.now() - versionMs : 0} ` +
          `total=${Date.now() - tUpdateItem}`,
      );
    }
    const tTokens = Date.now();
    const tokens = await freePlanTokens(auth);
    if (taskIdChanged && Date.now() - tTokens > 50) {
      console.log(`[updateItem] id=${id} freePlanTokens=${Date.now() - tTokens}`);
    }
    return {
      id,
      ...data,
      created: String(data.created),
      updated: String(data.updated),
      ...(await itemConnectionFields(auth, data)),
      ...tokens,
      ...(saved ? saveResultFields(saved, data) : {}),
    };
  } catch (error) {
    console.error("updateItem()", "ERROR", error);
    // Conflicts keep their type so each transport can report them as such.
    if (error instanceof ConflictError) throw error;
    if (isAccessRefusal(error)) throw error;
    throw new Error(`Failed to update item: ${error.message}`);
  }
}

export const RESTORE_HELP_TEXT = "Restored an earlier version";

const hasGenerationFailure = (item: any) =>
  item?.generationStatus === "failed" || Boolean(item?.generationError) || Boolean(item?.generationFailure);

const unknownVersion = (itemId: string, version: string) =>
  new InvalidInputError(`Version ${version} is not in the history of item ${itemId}.`, "unknown-version");

/**
 * Restore an item to one of its earlier versions (MCP update_item restore_version).
 *
 * Its own write path, not updateItem's: a restore makes no external write — no
 * connection intent, effect or write-through — and every restore, including one
 * to the current version (clearing a failed generation), commits in one
 * transaction fenced against generation like a content write.
 *
 * `trusted.externalWrites` must be false: a caller that wants a restore to write
 * through a connection has to add that deliberately.
 *
 * The target must be the item's current task or have a version record for this
 * item; this is what keeps out a task of another item, or of another free-plan
 * session under the shared trial uid. A missing record for the current task is
 * synthesized from the item; an older record without `langs` is normalized as the
 * history reader does. The version being replaced gets a record if it has none,
 * so the `previousVersion` returned can always be restored in turn.
 */
// The restored version's program couldn't be read. Whatever the task service
// answered — an outage, a refusal, or a body that isn't JSON — the caller gets
// one fixed message and the log a classification, never the response or its
// parser's error, which can quote it. Trying again can help only when the
// failure was the service's (unreachable, 5xx, 429, or an unreadable body).
function versionUnreadable(itemId: string, version: string, err: any): UnavailableError {
  const status = typeof err?.statusCode === "number" ? err.statusCode : (typeof err?.status === "number" ? err.status : 0);
  const network = /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ECONNABORTED|EPIPE|UND_ERR/i.test(String(err?.code ?? err?.cause?.code ?? ""));
  const kind = !err ? "no-code" : err.unreadable === true ? "unreadable" : network ? "network" : status ? `status-${status}` : "refused";
  const retry = kind === "unreadable" || kind === "network" || status >= 500 || status === 429;
  console.warn("restoreItemVersion: version could not be read", { itemId, version, kind });
  return new UnavailableError("That version couldn't be read, so nothing was restored.", { retry });
}

export async function restoreItemVersion({ auth, itemId, version, client, origin }: {
  auth: AuthArg; itemId: string; version: string; client?: string;
  // "external" when the restore came from outside the console (MCP): the restored
  // content then unmarks the item (marks.ts).
  origin?: WriteOrigin;
}, trusted: { externalWrites?: false; internal?: boolean } = {}) {
  if (trusted.externalWrites !== false) {
    throw new Error("restoreItemVersion: a restore makes no external writes; the caller must pass { externalWrites: false }");
  }
  if (typeof version !== "string" || !version) throw unknownVersion(itemId, String(version));
  await assertCanAuthor(auth, "restore");
  const itemRef = db().doc(`users/${auth.uid}/items/${itemId}`);
  const itemDoc = await itemRef.get();
  const itemData = itemDoc.exists ? itemDoc.data() : null;
  if (!itemData) throw new NotFoundError(`Item not found: ${itemId}`);
  if (!isItemVisibleToFreePlan(itemData, auth, { byId: true })) {
    if (isExpiredForFreePlan(itemData, auth)) throw buildItemExpiredError();
    throw new NotFoundError(`Item not found: ${itemId}`);
  }
  // A respondent-bound program carries the item's session, which only updateItem's and
  // the generation's commitGuard can establish; a restore doesn't try.
  if (respondentSessionsEnabled() && isRespondentBound(itemData.lang)) {
    throw new ConflictError("restore-unsupported", "This item's versions can't be restored here; open it in the console.");
  }
  adoptWorkspace(auth, itemData);
  const targetRef = db().doc(versionPath(auth.uid, itemId, version));
  // Fail fast on a target outside the item's history; the transaction decides.
  if (version !== itemData.taskId) {
    const pre = await targetRef.get();
    if (!pre.exists || pre.data()?.itemId !== itemId) throw unknownVersion(itemId, version);
  }
  // The restored version's program, for the lazy re-post (claim, share), read strictly:
  // a refusal or outage stops the restore with nothing written.
  let apiTask: any;
  try {
    apiTask = await getApiTask({ id: version, auth });
  } catch (err) {
    throw versionUnreadable(itemId, version, err);
  }
  const code = (Array.isArray(apiTask) ? apiTask[0] : apiTask)?.code;
  if (code === undefined || code === null) throw versionUnreadable(itemId, version, null);

  const outcome = await db().runTransaction(async (tx) => {
    const fresh = (await tx.get(itemRef)).data();
    if (!fresh) throw new NotFoundError(`Item not found: ${itemId}`);
    const now = Date.now();
    if (!isItemVisibleToFreePlan(fresh, auth, { byId: true }, now)) {
      if (isExpiredForFreePlan(fresh, auth, now)) throw buildItemExpiredError();
      throw new NotFoundError(`Item not found: ${itemId}`);
    }
    assertNoActiveGeneration(fresh);
    const previous: string | null = typeof fresh.taskId === "string" && fresh.taskId ? fresh.taskId : null;
    const sameVersion = previous === version;
    // All reads before any write. When the target is the current version the two
    // references coincide, and the one document is read once.
    const targetSnap = await tx.get(targetRef);
    const predecessorRef = previous && !sameVersion ? db().doc(versionPath(auth.uid, itemId, previous)) : null;
    const predecessorSnap = predecessorRef ? await tx.get(predecessorRef) : null;
    const targetData = targetSnap.exists ? targetSnap.data() : null;
    if (targetData && targetData.itemId !== itemId) throw unknownVersion(itemId, version);
    if (!targetData && !sameVersion) throw unknownVersion(itemId, version);
    const failed = hasGenerationFailure(fresh);
    if (sameVersion && !failed) {
      return { restored: false, previous, lang: fresh.lang, client: fresh.client };
    }
    // The target as one record: its stored chain, normalized, or the item's own
    // for a current version that has no record yet.
    const langs = targetData ? versionLangs(targetData) : [fresh.lang, ...(Array.isArray(fresh.upstreamLangs) ? fresh.upstreamLangs : [])];
    const lang = langs[0] ?? fresh.lang;
    const upstreamLangs = langs.slice(1);
    // The last read of this transaction: an external restore can unmark (marks.ts).
    const fenceOn = !sameVersion && isExternalOrigin(origin) ? await readMarksFence(tx) : true;
    const updates: Record<string, any> = {
      help: appendHelpEntry(fresh.help ?? "[]", RESTORE_HELP_TEXT, version, new Date(now)),
      generationStatus: "ready",
      generationError: null,
      generationFailure: null,
    };
    if (!sameVersion) {
      updates.taskId = version;
      updates.code = code;
      updates.lang = lang;
      updates.upstreamLangs = upstreamLangs;
      updates.updated = now;
      Object.assign(updates, nextContentRevision());
      if (isExternalOrigin(origin)) Object.assign(updates, externalUnmarkWrites(fresh, fenceOn));
      // A restore to a revision already in the item's acceptance log is accepted
      // here; any other restored revision is verified after the commit, below.
      if (acceptanceOf(fresh).recent.some(e => e.taskId === version)) {
        Object.assign(updates, acceptanceWrites({ ...fresh, lang }, version, (fresh.contentRevision ?? 0) + 1, now));
      }
    }
    if (auth.freePlan) updates.expiresAt = (updates.updated || fresh.updated || now) + freePlanItemTtlMs();
    // Each version reference is written once. The target: created from the item when
    // it is the current version with no record, otherwise revisited.
    if (targetData) {
      tx.update(targetRef, { lastSeenAt: now });
    } else {
      tx.create(targetRef, currentVersionDoc({ auth, itemId, item: fresh, now, label: "Restored current version" }));
    }
    // The version being replaced keeps a record, so it can be restored in turn.
    if (predecessorRef && !predecessorSnap?.exists) {
      tx.create(predecessorRef, currentVersionDoc({ auth, itemId, item: fresh, now, label: "Before restore" }));
    }
    tx.update(itemRef, updates);
    return { restored: true, previous, lang, client: fresh.client, changed: !sameVersion };
  });
  if (outcome.restored && (outcome as any).changed && keepsAcceptance(outcome.lang)) await acceptCurrent(auth, itemId, version);
  if (outcome.restored && (outcome as any).changed) {
    // A restore moves the content, so it is the same edit signal as an update. It is
    // not a trial revision: no model ran and no new content was made.
    emitEvent("item_updated", { ...actor(auth), lang: outcome.lang, app: outcome.client ?? client ?? "console", source: "restore", internal: trusted.internal || undefined });
  }
  return { itemId, version, previousVersion: outcome.previous, restored: outcome.restored };
}

const checkRevision = (revision: unknown, what = "revision") => {
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
    throw new InvalidInputError(`${what} must be a non-negative integer.`, `invalid-${what}`);
  }
};

// Viewing an item never changes its mark: only the user's own mark change does. These
// two answer the shipped consoles that still report views (markItemViewed: release
// rmxi3qk1a; acknowledgeItemViewed: rmxi1al8h) with the item's state, writing nothing.
async function viewedItem(auth: AuthArg, id: string, revision: number) {
  checkRevision(revision);
  const data = (await db().doc(`users/${auth.uid}/items/${id}`).get()).data();
  if (!data || !isItemVisibleToFreePlan(data, auth, { byId: true })) throw new NotFoundError("Item not found");
  return data;
}

export async function markItemViewed({ auth, id, revision }: { auth: AuthArg; id: string; revision: number; unmarkSeq?: number }) {
  const data = await viewedItem(auth, id, revision);
  return { mark: data.mark || 1, contentRevision: data.contentRevision ?? 0, unmarkSeq: unmarkSeqOf(data) };
}

export async function acknowledgeItemViewed({ auth, id, revision }: { auth: AuthArg; id: string; revision: number }) {
  const data = await viewedItem(auth, id, revision);
  return { unviewed: isUnmarked(data) || data[UNVIEWED_FIELD] === true, contentRevision: data.contentRevision ?? 0 };
}

// The languages in which the user has an unmarked item the items list would show: not
// expired, and for a free-plan caller only its own workspace. The namespace is a query
// filter, not a check after it: free-plan workspaces share one uid, so filtering in
// memory would read every trial workspace's items on every poll.
//
// `legacy`: for the shipped console, also the languages of items still flagged
// `unviewed` (not hidden), before the backfill moves them to mark 6.
export async function getUnmarkedLangs({ auth, legacy = false }: { auth: AuthArg; legacy?: boolean }): Promise<string[]> {
  const base = () => {
    let query: FirebaseFirestore.Query = db().collection(`users/${auth.uid}/items`);
    if (auth.freePlan) query = query.where("sessionNamespace", "==", auth.sessionNamespace);
    return query;
  };
  const queries = [base().where("mark", "==", UNMARKED_MARK)];
  if (legacy) queries.push(base().where(UNVIEWED_FIELD, "==", true));
  const snaps = await Promise.all(queries.map(q => q.select("lang", "mark", "sessionNamespace", "expiresAt").get()));
  const now = Date.now();
  const langs = new Set<string>();
  for (const snap of snaps) {
    for (const doc of snap.docs) {
      const data = doc.data();
      if (Number(data.mark) === 5) continue;
      if (!isItemVisibleToFreePlan(data, auth, {}, now)) continue;
      if (typeof data.lang === "string" && data.lang) langs.add(data.lang);
    }
  }
  return Array.from(langs).sort();
}

// How many items the user has in each language, all clients, not counting
// mark 5 (the Tools view hides it). Aggregate counts only: no item document is
// read or returned, so one request for every language costs a few reads, where
// listing each language's items to count them tied up the server on every
// Tools page load. Unlike getItems, it also counts items with no task yet.
export async function countItems({ auth, langs }: { auth: AuthArg; langs: string[] }) {
  const count = async query => (await query.count().get()).data().count;
  return Promise.all(langs.map(async lang => {
    let query = db().collection(`users/${auth.uid}/items`).where("lang", "==", lang);
    if (auth.freePlan) {
      query = query.where("sessionNamespace", "==", auth.sessionNamespace);
    }
    const [all, hidden] = await Promise.all([count(query), count(query.where("mark", "==", 5))]);
    return { lang, count: all - hidden };
  }));
}

// The names of the user's items in a language (optionally one mark), all
// clients. Reads only the name field: for callers that need names alone, such
// as the Tools view's approved-thumbnail set, getItems' full items (transcripts,
// legacy reads, connection lookups) are wasted work.
export async function getItemNames({ auth, lang, mark }: { auth: AuthArg; lang: string; mark?: number | null }) {
  let query = db().collection(`users/${auth.uid}/items`).where("lang", "==", lang);
  if (mark !== undefined && mark !== null) {
    query = query.where("mark", "==", mark);
  }
  if (auth.freePlan) {
    query = query.where("sessionNamespace", "==", auth.sessionNamespace);
  }
  const snap = await query.select("name").get();
  return snap.docs.map(doc => doc.get("name")).filter(name => typeof name === "string" && name !== "");
}

// A lazy re-post's commit (getItem, getItems): the task posted under the reader's uid is
// written only onto the item as it was read: still without a task, at the same content
// revision. A read that lost a race to another write (another read's re-post, a save) writes
// nothing and answers with the item's current taskId.
//
// The taskId, contentRevision and unviewed flag it answers with come from the same snapshot
// (the one this transaction read, plus its own write), so a reader never pairs a task with
// another write's revision. The console acknowledges a revision it displayed by number.
export async function commitRepostedTask(ref: FirebaseFirestore.DocumentReference, read: any, taskId: string): Promise<{
  written: boolean; taskId: string | null; contentRevision: number; unviewed: boolean; mark: number; unmarkSeq: number;
}> {
  return db().runTransaction(async (tx) => {
    const fresh = (await tx.get(ref)).data();
    if (!fresh || fresh.taskId || (fresh.contentRevision ?? 0) !== (read?.contentRevision ?? 0)) {
      return {
        written: false,
        taskId: fresh?.taskId ?? null,
        contentRevision: fresh?.contentRevision ?? 0,
        unviewed: fresh?.[UNVIEWED_FIELD] === true,
        mark: fresh?.mark || 1,
        unmarkSeq: unmarkSeqOf(fresh),
      };
    }
    tx.update(ref, { taskId, ...nextContentRevision() });
    return {
      written: true, taskId, contentRevision: (fresh.contentRevision ?? 0) + 1, unviewed: fresh[UNVIEWED_FIELD] === true,
      mark: fresh.mark || 1, unmarkSeq: unmarkSeqOf(fresh),
    };
  });
}

// The mark state a read reports, from one snapshot: the mark, and the revision and
// unmark the console marks once it has shown them. `unviewed` is the raw legacy flag
// (the GraphQL layer projects it for shipped consoles).
const viewFields = (snapshot: any) => ({
  mark: snapshot?.mark || 1,
  contentRevision: snapshot?.contentRevision ?? 0,
  unmarkSeq: unmarkSeqOf(snapshot),
  unviewed: snapshot?.[UNVIEWED_FIELD] === true,
});

export async function getItems({ auth, lang, mark, client }) {
  try {
    // Build the base query (lang + optional mark + free-plan). Client filtering
    // happens in memory below so items without a client/app field are treated
    // as 'console' (the default).
    let baseQuery = db()
      .collection(`users/${auth.uid}/items`)
      .where("lang", "==", lang);
    if (mark !== undefined && mark !== null) {
      baseQuery = baseQuery.where("mark", "==", mark);
    }
    if (auth.freePlan) {
      baseQuery = baseQuery.where("sessionNamespace", "==", auth.sessionNamespace);
    }
    // Filtering rules:
    //   client undefined/'all' → no client filter, fetch all.
    //   client === 'console'   → fetch all and memory-filter, since missing
    //                            client field implicitly means console.
    //   client === <other>     → pure server-side `where("client", "==", X)`.
    let docs;
    if (!client || client === 'all') {
      const snap = await baseQuery.get();
      docs = snap.docs;
    } else if (client === 'console') {
      const snap = await baseQuery.get();
      docs = snap.docs.filter(d => (d.data().client ?? 'console') === 'console');
    } else {
      const snap = await baseQuery.where("client", "==", client).get();
      docs = snap.docs;
    }
    // Get the user's sharedItems data to add to items (skip on free plan — shared
    // items are not supported there).
    const sharedItemsData = auth.freePlan
      ? {}
      : (await db().doc(`users/${auth.uid}`).get()).data()?.sharedItems || {};

    const now = Date.now();

    // Process items in parallel and fetch legacy data if needed. Each doc may make
    // its own postTask HTTP call and/or legacy-help read; running them concurrently
    // avoids an N-item network waterfall. Order is restored by the sort below.
    const settled = await Promise.all(docs.map(async (doc) => {
      const data = doc.data();
      // Listing path — stays session-gated (no byId): a session must not enumerate
      // another session's items. `now` moves to the 4th arg after the new `opts`.
      if (!isItemVisibleToFreePlan(data, auth, {}, now)) return null;
      let help = data.help;
      let taskId = data.taskId;
      let view = viewFields(data);

      // If item doesn't have a taskId (e.g., shared item), post the task to create one
      if (!taskId && data.code) {
        try {
          const taskData = await postTask({
            auth,
            task: {
              lang: data.lang,
              code: data.code,
            },
            ephemeral: false,
            isPublic: false,
          });

          if (taskData && taskData.id) {
            // Update the item with the new taskId, only onto the item as it was read.
            const committed = await commitRepostedTask(doc.ref, data, taskData.id);
            taskId = committed.taskId;
            view = viewFields(committed);
            // This repost is where a shared/claimed item's v1 comes into
            // existence — the copy sites deliberately leave taskId null, and the
            // original's taskId isn't in this uid's ACL, so it can't be recorded
            // there. Idempotent, so re-running on a later read is harmless.
            if (committed.written) await recordVersion({
              auth,
              itemId: doc.id,
              taskId,
              lang: data.lang,
              upstreamLangs: data.upstreamLangs,
              name: data.name,
              mark: data.mark,
              client: data.client,
              source: data.claimedFrom ? "claim" : "share",
            });
          }
        } catch (error) {
          console.error(
            "getItems()",
            "Failed to create task for item",
            doc.id,
            error,
          );
        }
      }

      // For backward compatibility: fetch help from legacy taskIds collection
      if (!help && taskId) {
        try {
          const taskDoc = await db()
            .doc(`users/${auth.uid}/taskIds/${taskId}`)
            .get();
          if (taskDoc.exists) {
            const taskData = taskDoc.data();
            help = taskData.help || "[]";
          }
        } catch (error) {
          console.log(
            "getItems()",
            "Failed to fetch legacy task data for item",
            doc.id,
            error,
          );
        }
      }

      // Get the sharedWith list for this item
      const sharedWith = sharedItemsData[doc.id]?.sharedWith || [];

      // Skip items without a valid taskId
      if (!taskId) {
        console.log("getItems()", "Skipping item with null taskId", doc.id);
        return null;
      }

      const item = {
        id: doc.id,
        name: data.name,
        taskId,
        lang: data.lang,
        mark: data.mark || 1, // Default to mark 1 if not set
        help: help || "[]",
        isPublic: data.isPublic || false,
        created: String(data.created),
        updated: data.updated ? String(data.updated) : String(data.created),
        sharedWith: sharedWith,
        sharedFrom: data.sharedFrom || null, // Include sharedFrom field if present
        client: data.client ?? 'console',
        upstreamLangs: Array.isArray(data.upstreamLangs) ? data.upstreamLangs : [],
        generationStatus: data.generationStatus ?? null,
        generationError: data.generationError ?? null,
        generationFailure: storedGenerationFailure(data.generationFailure),
        generationStartedAt: data.generationStartedAt ? String(data.generationStartedAt) : null,
        generationDeadlineAt: data.generationDeadlineAt ? String(data.generationDeadlineAt) : null,
        generationChars: typeof data.generationChars === "number" ? data.generationChars : null,
        publicationId: data.publicationId ?? null,
        publishedTaskId: data.publishedTaskId ?? null,
        ...view,
        // Resolved once per request for the whole list (lib/current-connection.ts).
        ...(await itemConnectionFields(auth, data)),
      };

      const timestamp = data.updated || data.created || 0;
      return { ...item, _sortKey: timestamp };
    }));

    const items = settled.filter(Boolean);
    items.sort((a, b) => b._sortKey - a._sortKey);
    return items.map(({ _sortKey, ...item }) => item);
  } catch (error) {
    console.error("getItems()", "ERROR", error);
    throw new Error(`Failed to get items: ${error.message}`);
  }
}

export async function getItemClientTags({ auth, lang }) {
  try {
    let query = db()
      .collection(`users/${auth.uid}/items`)
      .where("lang", "==", lang);
    if (auth.freePlan) {
      query = query.where("sessionNamespace", "==", auth.sessionNamespace);
    }
    const snapshot = await query.select("client", "expiresAt").get();
    const now = Date.now();
    const tags = new Set<string>();
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (auth.freePlan && typeof data.expiresAt === "number" && data.expiresAt <= now) continue;
      // Items with no client field are considered 'console'.
      tags.add(data.client ?? 'console');
    }
    return Array.from(tags).sort();
  } catch (error) {
    console.error("getItemClientTags()", "ERROR", error);
    return [];
  }
}

// `includeSpec` is server-internal and defaults off on purpose: /api/item dumps this return
// value straight to JSON (`res.status(200).json(item)`), so unconditionally projecting the
// cached spec would bloat that response for every caller. Only getSpec asks for it.
export async function getItem({ auth, id, includeSpec = false, connectionFields = true, typedErrors = false }: {
  auth: AuthArg;
  id: string;
  includeSpec?: boolean;
  typedErrors?: boolean;
  // The current connection is looked up through Policy, which only the console
  // may call; callers that don't show it (MCP, revision preparation) skip it.
  connectionFields?: boolean;
}) {
  try {
    const itemRef = db().doc(`users/${auth.uid}/items/${id}`);
    const itemDoc = await itemRef.get();

    if (!itemDoc.exists) {
      return null;
    }

    const data = itemDoc.data();
    // By-id read: the item id is the capability (mirrors the public form page), so a
    // stateless MCP client can retrieve an item it created under a prior session.
    if (!isItemVisibleToFreePlan(data, auth, { byId: true })) {
      if (isExpiredForFreePlan(data, auth)) throw buildItemExpiredError();
      return null;
    }
    let help = data.help;
    let taskId = data.taskId;
    let view = viewFields(data);

    // If the item has no taskId (e.g., copied via shareItem or claim flow),
    // post the task under the current uid to bind it. Mirrors the guard in
    // getItems().
    if (!taskId && data.code) {
      try {
        const taskData = await postTask({
          auth,
          task: { lang: data.lang, code: data.code },
          ephemeral: false,
          isPublic: false,
        });
        const committed = taskData?.id ? await commitRepostedTask(itemRef, data, taskData.id) : null;
        if (committed) {
          taskId = committed.taskId;
          view = viewFields(committed);
        }
        if (committed?.written) {
          // Mirrors getItems(): the repost is where a shared/claimed item's
          // first version record is born.
          await recordVersion({
            auth,
            itemId: id,
            taskId,
            lang: data.lang,
            upstreamLangs: data.upstreamLangs,
            name: data.name,
            mark: data.mark,
            client: data.client,
            source: data.claimedFrom ? "claim" : "share",
          });
        }
      } catch (error) {
        console.error("getItem(): failed to create task for item", id, error);
      }
    }

    // For backward compatibility: fetch help from legacy taskIds collection
    if (!help && taskId) {
      try {
        const taskDoc = await db().doc(`users/${auth.uid}/taskIds/${taskId}`).get();
        if (taskDoc.exists) {
          const taskData = taskDoc.data();
          help = taskData.help || "[]";
        }
      } catch (error) {
        console.log("getItem()", "Failed to fetch legacy task data", error);
      }
    }

    return {
      id: id,
      name: data.name,
      taskId: taskId,
      lang: data.lang,
      mark: data.mark || 1,
      help: help || "[]",
      isPublic: data.isPublic || false,
      created: String(data.created),
      updated: data.updated ? String(data.updated) : String(data.created),
      client: data.client ?? 'console',
      upstreamLangs: Array.isArray(data.upstreamLangs) ? data.upstreamLangs : [],
      // Absent status ⇒ legacy/synchronous item, treated as ready by clients.
      generationStatus: data.generationStatus ?? null,
      generationError: data.generationError ?? null,
      generationFailure: storedGenerationFailure(data.generationFailure),
      generationStartedAt: data.generationStartedAt ? String(data.generationStartedAt) : null,
      generationDeadlineAt: data.generationDeadlineAt ? String(data.generationDeadlineAt) : null,
      // The SINGLE-item resolver, which is the one the MCP polls. Adding this field
      // to the list resolver alone left the counter reading null for every
      // render_item call while Firestore held 12,512 — the write worked and the
      // read looked broken. Two shaping sites, both need the field.
      generationChars: typeof data.generationChars === "number" ? data.generationChars : null,
      publicationId: data.publicationId ?? null,
      publishedTaskId: data.publishedTaskId ?? null,
      ...view,
      // Without connection fields, only the Policy-backed current connection is
      // skipped: the last write is the item's own (Firestore) record.
      ...(connectionFields ? await itemConnectionFields(auth, data) : { lastWrite: itemWriteFields(data.lastWrite) }),
      // The v2 job pointer (Phase 3.5); transports that report failure details read the job.
      generation: data.generation ?? null,
      // Claim token only — a read must be able to offer "save this item" for the
      // workspace the item actually lives in (this retrieval path is where the
      // claim link is surfaced, after the agent polls a create to "ready"), but
      // it must NOT hand back a workspace handle: seeing an item is not joining
      // its workspace. Minted from the ITEM's namespace, not the reader's, which
      // is the whole fix — the reader's ephemeral namespace holds nothing.
      ...(await freePlanClaimTokenFor(auth, data.sessionNamespace)),
      ...(includeSpec ? { spec: data.spec ?? null } : {}),
    };
  } catch (error) {
    console.error("getItem()", "ERROR", error);
    // REST reports a free-plan refusal (an expired item) by its code; GraphQL
    // and MCP have always seen it wrapped, and still do.
    if (typedErrors && error instanceof FreePlanError) throw error;
    throw new Error(`Failed to get item: ${error.message}`);
  }
}

export async function shareItem({ auth, itemId, targetUserId }) {
  requireFullAccount(auth, "sharing");
  await assertCanAuthor(auth, "share");
  try {
    // Validate that the source item exists and belongs to the current user
    const itemRef = db().doc(`users/${auth.uid}/items/${itemId}`);
    const itemDoc = await itemRef.get();

    if (!itemDoc.exists) {
      return {
        success: false,
        message: "Item not found",
        newItemId: null,
      };
    }

    // Validate that the target user exists
    const targetUserRef = db().doc(`users/${targetUserId}`);
    const targetUserDoc = await targetUserRef.get();

    if (!targetUserDoc.exists) {
      return {
        success: false,
        message: "Target user not found",
        newItemId: null,
      };
    }

    const itemData = itemDoc.data();
    // Sharing a respondent-bound item makes a new respondent, which needs a fresh response.
    try {
      await assertCopyAllowed({ label: itemData.lang, taskId: itemData.taskId, code: itemData.code, auth });
    } catch (err) {
      if (!(err instanceof RespondentSessionRefused)) throw err;
      if (err.reason !== "respondent-session-copy-unsupported") return { success: false, message: err.message, newItemId: null };
      // A survey response (RESPONDENT_SESSIONS on): the recipient gets a fresh copy with its own
      // session and no answers (respondent-copy.ts), or a refusal saying why; nothing else.
      try {
        const shared = await shareRespondentItem({ auth, itemId, targetUserId });
        return { success: true, message: `Item shared successfully with ${targetUserId}`, newItemId: shared.id };
      } catch (refused) {
        if (refused instanceof RespondentSessionRefused || refused instanceof NotFoundError) return { success: false, message: refused.message, newItemId: null };
        throw refused;
      }
    }

    // Create a new item in the target user's collection with "(from <uid>)" suffix
    const targetItemRef = db().collection(`users/${targetUserId}/items`).doc();
    const newItemId = targetItemRef.id;
    const timestamp = Date.now();

    // Add a note to the help transcript about where the item was shared from
    let updatedHelp = itemData.help || "[]";
    try {
      const helpArray = JSON.parse(updatedHelp);
      // Add a note at the end of the help transcript (since display is reversed)
      helpArray.push({
        role: "system",
        content: `Shared by ${auth.uid}`,
        timestamp: timestamp,
        taskId: itemData.taskId // Include the original task ID for clickability
      });
      updatedHelp = JSON.stringify(helpArray);
    } catch (error) {
      // If help is not valid JSON, create a new array with the note
      updatedHelp = JSON.stringify([{
        role: "system",
        content: `Shared by ${auth.uid}`,
        timestamp: timestamp,
        taskId: itemData.taskId // Include the original task ID for clickability
      }]);
    }

    // Never the source's respondent session: the recipient is a new respondent. Nor the
    // source's save receipt, which belongs to the sender's console.
    const {
      lastClientSave: _senderReceipt, unmarkSeq: _seq, unmarkSource: _source, [UNVIEWED_FIELD]: _flag, ...sourceFields
    } = withoutAcceptance(withoutRespondentSession(itemData));
    const sharedItem: Record<string, any> = {
      ...sourceFields,
      mark: markedCopyMark(itemData.mark),
      id: newItemId,
      taskId: null, // Clear the task ID - it will be created when the user loads the item
      name: itemData.name,
      help: updatedHelp,
      sharedFrom: auth.uid, // Track who shared this item
      created: timestamp,
      updated: timestamp,
      // Don't copy the isPublic flag - let the recipient decide
      isPublic: false,
    };

    // The recipient hasn't seen it: unmarked, when it has content a read can re-post.
    // In a transaction that reads the marks fence (marks.ts).
    await db().runTransaction(async (tx) => {
      const fenceOn = await readMarksFence(tx);
      tx.set(targetItemRef, isRenderableCopy(itemData) ? { ...sharedItem, ...newUnmarkedFields(fenceOn, sharedItem.mark) } : sharedItem);
    });

    // Update the sender's user document to track shared items
    const senderUserRef = db().doc(`users/${auth.uid}`);
    const senderUserDoc = await senderUserRef.get();

    const sharedItems = senderUserDoc.data()?.sharedItems || {};

    // Initialize the item's share record if it doesn't exist
    if (!sharedItems[itemId]) {
      sharedItems[itemId] = {
        sharedWith: [],
        sharedAt: {},
      };
    }

    // Add the target user if not already shared with
    if (!sharedItems[itemId].sharedWith.includes(targetUserId)) {
      sharedItems[itemId].sharedWith.push(targetUserId);
    }

    // Record when it was shared
    sharedItems[itemId].sharedAt[targetUserId] = timestamp;

    // Update the sender's user document
    await senderUserRef.update({
      sharedItems: sharedItems,
    });

    return {
      success: true,
      message: `Item shared successfully with ${targetUserId}`,
      newItemId: newItemId,
    };
  } catch (error) {
    console.error("shareItem()", "ERROR", error);
    return {
      success: false,
      message: `Failed to share item: ${error.message}`,
      newItemId: null,
    };
  }
}

// A page of an account's items across languages, newest first, for the REST
// API's GET /items. Equality filters only, sorted in memory like getItems, so
// no composite index is needed. Free-plan listing is limited to the caller's
// workspace (by-id reads stay open, per isItemVisibleToFreePlan); archived
// items (mark 5) are left out.
export async function listItemSummaries({ auth, lang, offset = 0, limit = 25, now = Date.now() }: {
  auth: AuthArg;
  lang?: string;
  offset?: number;
  limit?: number;
  now?: number;
}) {
  let query = db().collection(`users/${auth.uid}/items`) as FirebaseFirestore.Query;
  if (auth.freePlan) query = query.where("sessionNamespace", "==", auth.sessionNamespace ?? "");
  if (lang) query = query.where("lang", "==", lang);
  const snap = await query.select(
    "name", "lang", "mark", "taskId", "created", "updated", "generationStatus", "generationError", "generationFailure",
    "generationStartedAt", "generationDeadlineAt", "generationChars", "generation", "lastWrite",
    "sessionNamespace", "expiresAt", "freePlan",
  ).get();
  // Hidden destinations are left out before paging, so they take no slot and no count.
  const rows = snap.docs
    .map(d => ({ id: d.id, ...d.data() } as any))
    .filter(d => d.mark !== 5 && isItemVisibleToFreePlan(d, auth, {}, now))
    .sort((a, b) => (Number(b.updated || b.created) || 0) - (Number(a.updated || a.created) || 0));
  return {
    total: rows.length,
    items: rows.slice(offset, offset + limit).map(d => ({
      id: d.id,
      name: d.name ?? null,
      lang: d.lang,
      taskId: d.taskId ?? null,
      created: d.created != null ? String(d.created) : null,
      updated: d.updated != null ? String(d.updated) : null,
      generationStatus: d.generationStatus ?? null,
      generationError: d.generationError ?? null,
      generationFailure: storedGenerationFailure(d.generationFailure),
      generationStartedAt: d.generationStartedAt ? String(d.generationStartedAt) : null,
      generationDeadlineAt: d.generationDeadlineAt ? String(d.generationDeadlineAt) : null,
      generationChars: typeof d.generationChars === "number" ? d.generationChars : null,
      generation: d.generation ?? null,
      lastWrite: itemWriteFields(d.lastWrite),
    })),
  };
}
