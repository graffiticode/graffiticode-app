// Moved from pages/api/index.ts (startCodeGeneration) — Phase 1: untangle
// inside the console. Since 2026-10-17 it reserves generation protocol v2 jobs
// only (generation-jobs.ts); the v1 producer and worker are retired.

import { FreePlanError } from "./lib/free-plan-context.js";
import { isAccessRefusal } from "./errors.js";
import { hashUid, langKey } from "./lib/funnel-events.js";
import { hasInternalToken, isInternalRequest } from "./lib/funnel-exclusions.js";
import { registerFirstCreateAttempt, resolveFirstOutcome } from "./lib/workspace-registry.js";
import { resolveAuth } from "./auth.js";
import { adoptWorkspaceFromSibling } from "./claims.js";
import { reserveGeneration } from "./generation-jobs.js";
import { parseWriteOrigin } from "./marks.js";
import { assertCanAuthor, assertItemCreateAllowed } from "./access.js";
import { assertFreePlanPromptLength } from "./lib/free-plan-quota.js";

// startCodeGeneration: reserve a v2 job (with the item shell, for a create) and
// wake the console's worker. Serves create_item and update_item.
// `trusted` carries what only an in-process caller may set: `externalWrites:
// false` from the MCP backend (core-backend.ts), so MCP authoring never writes
// outside Graffiticode. A separate argument, never read from `args`, because
// GraphQL and REST hand their request input straight to `args`. `internal` is
// the same kind of argument: the MCP server has already checked X-GC-Internal.
export async function startGeneration(ctx: any, args: any, trusted: { externalWrites?: false; internal?: boolean } = {}) {
  const {
    itemId,
    siblingOf,
    lang,
    name,
    client,
    // "external" from transports outside the console (unviewed.ts).
    origin,
    clientKind,
    geoCountry,
    prompt,
    modification,
    currentSrc,
    currentData,
    // The item's taskId the revision was prepared against (core reviseItem).
    // v2 refuses the revision if the item has moved on since.
    baseTaskId,
    // REST Idempotency-Key claim (core/idempotency.ts), bound in the reservation.
    idempotency,
  } = args;

  // Our own test traffic: stamped on the workspace row and, through the job, on
  // the funnel events its outcome records, so the reports can skip it.
  const internal = trusted.internal === true || hasInternalToken(ctx.internalHeader);

  // The agent OMTM counts a workspace's FIRST create attempt, any outcome.
  // Gated on `!itemId` because this resolver serves update_item too, and a
  // revision is not a new workspace.
  //
  // Free-plan registers BEFORE resolveAuth: the namespace is already on ctx,
  // so an attempt whose credential exchange fails still lands a row.
  //
  // The hints arrive either way — a GraphQL arg (explicit, per call) or a
  // header (per connection). Whichever the caller sends.
  //
  // geoCountry MUST be forwarded: MCP→console is a server-to-server fetch
  // from Cloud Run, so there is no edge in front of this request to read it
  // from. Reading our own headers here would record our egress region.
  const hints = {
    lang: langKey(lang),
    clientKind: clientKind ?? ctx.clientKind,
    geoCountry: geoCountry ?? ctx.geoCountry,
  };
  //
  // Also gated on `!siblingOf`: a sibling create JOINS an existing workspace,
  // so it is by definition not a new one. Without this, a transport-per-call
  // client registers one "new creating workspace" per ITEM and the agent OMTM
  // reports create volume as user growth.
  if (!itemId && !siblingOf && ctx.freePlan && ctx.sessionNamespace) {
    await registerFirstCreateAttempt({
      key: ctx.sessionNamespace,
      auth: "free",
      ...hints,
      internal: internal || isInternalRequest({
        internalHeader: ctx.internalHeader,
        sessionNamespace: ctx.sessionNamespace,
      }),
    });
  }

  const auth = await resolveAuth(ctx);

  // Adopt BEFORE createItem: freePlanItemFields(auth) stamps the new item with
  // auth.sessionNamespace, so the rebind has to land first or the item is
  // written into the very workspace we are trying to escape.
  if (!itemId) {
    await adoptWorkspaceFromSibling(auth, siblingOf);
  }

  // Authenticated has to wait for the uid. Keyed on sha256(uid) so a token
  // rotation doesn't invent a second workspace.
  //
  // Free-plan reads the ADOPTED namespace, not the header's: resolveFirstOutcome
  // has to land on the row this create actually belongs to.
  let workspaceKey = ctx.freePlan
    ? (auth.sessionNamespace ?? ctx.sessionNamespace)
    : undefined;
  if (!ctx.freePlan && auth.uid) {
    workspaceKey = hashUid(auth.uid);
    if (!itemId) {
      await registerFirstCreateAttempt({
        key: workspaceKey,
        auth: "firebase",
        ...hints,
        internal: internal || isInternalRequest({
          internalHeader: ctx.internalHeader,
          uidHash: workspaceKey,
        }),
      });
    }
  }
  try {
    // Every generation needs a paid account (or the trial); only a new item
    // also runs the creation quota, as createItem does.
    if (itemId) await assertCanAuthor(auth, "generate");
    else await assertItemCreateAllowed(auth, lang, "generate");
    // The prompt-length checks generateCode applies, run here too so a refusal
    // reaches the caller now rather than as a failed job on its next poll.
    if (auth.freePlan) assertFreePlanPromptLength(prompt);
    const reserved = await reserveGeneration({
      auth, itemId, lang, name, client, origin: parseWriteOrigin(origin), prompt, modification, currentSrc, currentData,
      ...(baseTaskId !== undefined ? { baseTaskId } : {}),
      sessionNamespace: ctx.sessionNamespace, sessionUuid: ctx.sessionUuid, workspaceKey, idempotency,
      externalWrites: trusted.externalWrites === false ? false : true,
      internal,
    });
    return {
      itemId: reserved.itemId,
      status: "generating",
      workspaceNamespace: auth.freePlan ? (auth.sessionNamespace ?? null) : null,
    };
  } catch (err) {
    if (itemId) throw err;
    // The synchronous half of firstOutcome: a refused create (the quota gate,
    // say) is still the workspace's first attempt, and leaves no item row.
    await resolveFirstOutcome(workspaceKey, err instanceof FreePlanError || isAccessRefusal(err) ? "wall" : "error");
    if (isAccessRefusal(err)) throw err;
    // createItem's wording, which callers have always seen.
    const wrapped = new Error(`Failed to create item: ${(err as Error).message}`);
    (wrapped as Error & { cause?: unknown }).cause = err;
    throw wrapped;
  }
}
