# Respondent sessions: a console proposal

**Superseded in part (2026-12-01):** L0182 stays compile-only (graffiticode repo `docs/c4-identity-alternative.md`, #506), and the continuation protocol of §4.4 is retired. The console's behaviour now follows [respondent-sessions-transition.md](respondent-sessions-transition.md): revisions and claims keep a demonstrated session, Copy and Share make a fresh response.

**Status:** proposal, revised after review (2026-11-25), and aligned on 2026-11-29 with the graffiticode api's merged continuation contract (protocol (c): bindings and operations in the api's store; `packages/api/src/continuations.js`, `respondent.js`). **The foundation is implemented behind `RESPONDENT_SESSIONS=on` (default off):** the server-owned `respondentSession`, its folding and validation (§4.2), and the `respondent-authority` route (§4.3), in `packages/core/src/respondent-session.ts` and `packages/console/src/lib/respondent-authority.ts`. While it is on, the console's Copy and Share of a survey response make a fresh copy (below), and a claim keeps each survey response's demonstrated session (respondent-sessions-transition.md). **§4.1's reconstruction is implemented and not wired** (`packages/core/src/respondent-copy.ts`, 2026-11-30): `copyRespondentItem` and `shareRespondentItem` make a fresh item from the canonical task's validated survey form. Copy keeps ordinary Copy's creation gate and billing; Share goes only to a full account (never the shared trial or eval account) and commits the recipient's item with the sender's share record. The console's Copy menu (`createItem` naming its source item) and Share (`shareItem`) call them while `RESPONDENT_SESSIONS` is on (wired 2026-12-01); with it off, both copy as before. **§4.4's transfer orchestration is implemented and not wired** (`packages/core/src/continuation-transfers.ts`, 2026-12-01): `transferResponse` continues one of a signed-in user's L0182 responses to another existing user, under a stable action id bound to the sender, the source item, its frozen input and the recipient; no route, button or flow calls it. **The explicit claim and transfer actions are implemented** (`packages/core/src/continuation-actions.ts`, 2026-12-01): the console's GraphQL mutations `claimSurveyResponses` and `transferSurveyResponse` run them with the caller's verified credentials and a stable action id scoped to the caller. Both are off unless `RESPONDENT_SESSIONS=on` and `CONTINUATION_API_AUDIENCE` is set; no page or button calls them yet, and the ordinary claim is unchanged. **The console half of §4.4's continuation is implemented and inactive** (2026-11-30): C1 allocate, C3 finalize, C5 unlock, the cancellation tombstone and the acknowledgements, with the api client and a single-operation driver (`packages/core/src/continuation-*.ts`). It has no client unless `CONTINUATION_API_AUDIENCE` is set, needs `RESPONDENT_SESSIONS=on`, and nothing calls it: claim orchestration, transfers, the recovery runner and Copy/Share reconstruction are not implemented. Nothing else here is implemented. It changes no stored item, task or session, and historical sessions are never rewritten.

**Why now.** C4 in the backend (`graffiticode` `docs/c4-l0182-assignment-plan.md`) gives each L0182 respondent a durable survey assignment keyed by `(survey, session)`, where the session is the console item id folded into the program. On submission, C4 freezes the **assignment and the survey model** the answers were given against. It does not freeze the answer text, which stays in the program. The slice 0 inventory (`graffiticode` `docs/evidence/interpreter-c4-l0182/slice0-inventory.md`) showed that a copied literal session is **not** reliable evidence of who the respondent is or who owns the response: copies carry their source's session. The owner's direction (2026-11-25):
- a new respondent's copy gets a fresh session;
- revisions keep the session;
- continuing the same response under another owner keeps it, through explicit ownership rebinding.

This document proposes how the console does that. The backend's identity and migration decisions stay open and are not decided here.

**What the first review changed:**
1. Respondent authority is a separate lookup that C4 consumes. Item ownership, and C5 capture authority, are unchanged (§4.3).
2. A rebinding must prove authority over the **session**, not just the item: a verified current binding, claim-workspace proof, and an atomic check of the binding's revision, with retry, replay and concurrent claims defined (§4.4).
3. A server-owned session value is used by every generation and parse of an item, so a claimed item keeps its session through regenerations and MCP updates (§4.2).
4. Fresh copies accept only a validated single-survey form and refuse anything else. They keep named-version references exactly, and carry no answer-bearing transcript or cached recipe (§4.1).
5. The open choices are decided by the owner (§7).

**What the second review changed:**
1. Respondent authority names a **principal**, including a verified free-plan **workspace**. That workspace reaches C4 only as an attested field from a registered frontend, never inferred from the shared uid or the program (§4.3).
2. An item without `respondentSession` gets one only when its session is demonstrated. A historical copy's revision is refused until it is resolved explicitly. Every stored program's session is validated against the item's, literals included (§4.2).
3. A claim that can't prove authority over a session creates nothing for that item and offers "Start a new response". Nothing is reconstructed or discarded silently (§4.4).
4. Replay reads immutable operation records bound to the caller and the original request, so it survives later transfers (§4.4).
5. The route's audience and its caller allowlist are configured separately (§4.3).

## 1. Where we start

**How a session gets into a program.**
- An L0182 program writes `session-id get-val-public "itemId"`. The console resolves `itemId` when it parses (`packages/console/src/pages/api/index.ts:532`, `packages/core/src/lib/code-generation/generate-for-request.ts:523`).
- The parser **folds** it into a plain string literal (`graffiticode` `packages/parser/src/folder.js:72`).
- The item stores only that folded AST (`code`), with no source. From then on nothing records which literal came from `itemId`.
- **Generation always folds the item's own id.** A claimed item, whose program carries the free-plan item's session, would therefore get its own id folded in at its next regeneration, and silently become another respondent.

**What an item document carries besides its program:**
- `help`, the chat transcript, which can contain the answers as prompts;
- `spec`, the cached `get_spec` recipe, stored on the item document (`packages/core/src/spec.ts`).

Share and claim copy the item document.

**The paths that create or change an L0182 item's program:**

| Path | What it does to the session today | Where |
|---|---|---|
| Console chat generation | folds the item's **own** id | `generate-for-request.ts:523` |
| MCP `create_item` / `update_item` | reserves or reuses the item, and folds **its own** id | `packages/core/src/generation.ts` (`reserveGeneration`) |
| Editing in the console | keeps the program's existing literal | the editor re-posts the AST |
| Console **Copy** menu | a new item with the **same task**, so the same session and assignment, and the source's `help` | `packages/console/src/components/ItemsNav.tsx:128` (`createItem({ taskId, help })`) |
| **Share** with another user | the recipient gets a new item id, with the program and document copied, so the **sender's** session | `packages/core/src/items.ts:901` (`shareItem`), then a lazy re-post of the same code |
| Free-plan **claim** | the claimer gets a new item id, with the program and document copied, so the **free-plan item's** session | `packages/core/src/claims.ts` (`claimFreePlanSession`) |
| Eval item creation | folds the corpus example's **fixed** id, reused on every run | `packages/console/scripts/create-items-from-prompts.ts:437` |

Tasks are content-addressed, so a verbatim copy maps to the same task, and therefore to one stored compile and one assignment shared between source and copy.

## 2. Definitions

- **Respondent session:** the value that identifies one response for the backend, folded into the program.
- **The item's session:** the session an item's programs carry. Server-owned and stored on the item (§4.2). For an item that started its own response it equals the item's id; for a claimed or transferred item it is the session it continued.
- **A new respondent:** someone starting their own response, or the same person starting another. Copy, Share and an ordinary eval run are new respondents.
- **The same response, continuing:**
  - a revision (edit, regenerate, `update_item`);
  - a free-plan claim, or a future explicit transfer.
- **Respondent-bound language:** a language whose program carries a respondent session. Only L0182 is one today. Every other language is unaffected.

## 3. Rules

1. **A new respondent gets a fresh session**, the new item's own id, and starts **unanswered** (rule 4).
2. **Revisions keep the item's session**, however they are made (§4.2).
3. **Continuing the same response under another owner keeps the session, and rebinds respondent authority explicitly** (§4.3, §4.4).
   - The program is kept unchanged, answers included, so C4's assignment, and any frozen assignment and survey model, carry over.
   - Nothing infers authority from the copied literal.
4. **Answered copies: "start a new response".**
   - A copy of an answered item for a new respondent keeps the survey and nothing of the source's response, transcript or recipe.
   - Showing an answered response is **viewing** (the read-only view or link), which keeps the original session and authority and freezes nothing.
   - Continuing an answered response under another owner is rule 3, through claim or transfer only.
5. **History is not rewritten.** Existing items, tasks and sessions stay as they are. The rules apply to copies, claims and revisions made after they ship. A copy of a historical item follows rules 1 and 4.

## 4. Mechanism

### 4.1 A fresh copy: canonical reconstruction, strictly validated

The console never edits a folded AST. A fresh copy is **reconstructed** from a canonical form, and only from a form it has validated.

- **Declaration:** the language catalog (`packages/core/src/lib/languages.ts`) marks respondent-bound languages, `respondent: { binding: "itemId", freshCopy: "single-survey" }`. Only L0182 declares it.
- **The supported form** (validated on the source program's AST before anything is built):
  - the program's value is exactly **one** `survey`, so a list of surveys, several top-level expressions and a survey inside any other construct are all refused;
  - its `id` is a string literal: a bare survey id (`civic-priorities`) or a named version (`civic-priorities-7`);
  - its `session-id` is a string literal, or absent;
  - it contains no variables, conditionals, functions or `use`;
  - its other attributes are only `response` and that response's words.
- **The reconstruction:** `survey [id "<id exactly as written>" session-id get-val-public "itemId"]..`, parsed with `publicValues: { itemId: <the new item's session> }`.
  - A named version stays named, byte for byte, and a bare id stays bare.
  - No response is carried.
- **Refused:** any program outside the supported form. The copy isn't made, and the message names the reason. Nothing is guessed. The slice 0 inventory found every working production program in this form. The conformance corpus has multi-survey programs, and those are refused.
- **What the new item carries:** a new task (so a new stored compile, and in the backend a new assignment), `help` empty (`"[]"`), no `spec`, no version history, and the item's session set to its own id.
- **Provenance** (recording where `itemId` was folded at parse time) can follow later. It would widen the supported form without changing these rules.

### 4.2 The item's session: server-owned, used by every generation and parse

- **The field:** each L0182 item gets `respondentSession`, written only by the console's server code:
  - set to the item's own id when the item is created;
  - set to the continued session S by a claim or transfer (§4.4);
  - never written by a client, an agent tool or a program.
- **Every fold uses it.** Every path that parses or generates for an item reads its `respondentSession` and passes it as `publicValues.itemId`, never the item's own id:
  - the console chat (`generate-for-request.ts`);
  - MCP `create_item`/`update_item` (`generation.ts`);
  - the editor's parse (`pages/api/index.ts`);
  - eval scripts.

- **An item without the field (every item today) gets one only when its session is demonstrated,** on the first generation, parse or save that touches it, in the same transaction:
  - a new item with no current program, or an existing program with exactly one demonstrated literal `session-id` equal to the item's own id → `respondentSession` = the item's id;
  - an existing program with no `session-id`, a computed or ambiguous session, or a **different** literal session S (a historical copy) → **the revision is refused**, with a message, and nothing is stored. An existing sessionless program has no demonstrated durable identity; adding one could redraw a version under existing answers. The item is resolved explicitly first:
    - **continue S**, only through a rebinding that proves authority over S (§4.4);
    - or **start a new response**, an explicit fresh copy with its own new item id (§4.1), leaving the source unchanged. A sessionless program has no S to continue under this proposal; its revision remains blocked until C4's sessionless decision or an explicit new response.

    The fallback never silently switches a respondent from S to the item's id.
- **Every program stored for a respondent-bound item is validated after parsing,** whatever produced it: the console chat, MCP, the editor, the eval scripts. Supplying `publicValues.itemId` doesn't affect a literal, so the check is on the parsed result:
  - the program must have exactly one `session-id`, whose folded value equals the item's `respondentSession`, whether it came from `get-val-public "itemId"` or was written as a literal;
  - a different literal, a missing `session-id`, or more than one → refused. A generation retries or reports the error, and nothing is stored.
- **Effect:** a claimed item T carrying session S keeps S in every program it produces, so revisions stay one respondent.
- **Test:** claim (S into T) → regenerate in the console chat → MCP `update_item` → each resulting program's `session-id` is S, and C4 sees one identity throughout.

### 4.3 Respondent authority, separate from item authority

- **Item authority is unchanged.** `POST /api/internal/item-authority { itemId }` keeps answering who owns an item and whether it is public. Policy's C5 capture checks keep using it exactly as today.
- **A new, response-specific lookup, for unbound sessions only:** `POST /api/internal/respondent-authority { session }` answers with a **principal**, never a bare uid. Its top-level shapes are exactly the merged api's (`respondent.js` `buildRespondentAuthority`), nothing more:
  - `{ bound: false, principal }` from the item whose id equals the session;
  - `{ unknown: true }`, when there is no such item, or its holder can't be stated;
  - `{ ambiguous: true }`, when the item id is held under several users.

  **Bindings live only in the api's store** (protocol (c)). The api's freeze reads them itself and asks this route only about sessions it holds no binding for, so the console keeps no mirror and never answers `bound: true`; the api refuses such an answer.

  A principal is full, as the api compares it, every field:
  - `{ kind: "user", uid, installation: "graffiticode" }`;
  - `{ kind: "freePlan", uid, workspace, installation: "graffiticode" }`, where `workspace` is the item's recorded `sessionNamespace`. All free-plan workspaces share one backend uid, so the uid alone never identifies a free-plan respondent.

  Principal kind and workspace come from trusted server records. A free-plan item with a missing or invalid workspace answers unknown; it is never downgraded to a user principal containing the shared uid (`FREE_PLAN_UID`). Archive and free-plan expiry don't change the answer (the api's lifecycle §6). A session is any non-empty string, as L0182 accepts one. A lookup that fails answers 503, never unknown.
- **How a verified workspace reaches C4.** At submission C4 compares the respondent principal with the **caller's** principal.
  - For a free-plan caller, the workspace is established only by the frontend server (console or MCP server). It verifies the caller's signed workspace token (`mintSessionToken` / its verifier in `packages/core/src/lib/free-plan-session-token.ts`) and passes the workspace to the backend as an **attested field** on its own service-authenticated call. This is the same pattern as the installation plan's I-2.
  - The backend accepts that field only from a registered frontend identity, never from a request body, a user token, the shared uid or the program. With no attested workspace, a free-plan caller can't submit (a temporary refusal), and is never matched by uid.
- **Route authentication, configured in two separate settings** (both required; without them the route answers 404):
  - the **audience** the route requires in the caller's Google ID token, sent as `X-Caller-Identity` (`RESPONDENT_AUTHORITY_AUDIENCE`, the route's own URL or URN, never the item-authority route's);
  - the **caller allowlist**, the service accounts allowed to call it (`RESPONDENT_AUTHORITY_CALLERS`): exactly the backend identity that runs C4's submission check, chosen with C4's identity decision.

  A token with the right audience from an unlisted caller is refused, and so is a listed caller with the wrong audience.
- **Only C4 consumes it**, for its submission check. C4's plan is to name this lookup explicitly when its identity decision is made. Nothing else reads respondent authority, and no existing behavior changes.
- **The binding record** is the api's, not the console's (protocol (c), the api's `continuations.js`):
  - `respondent-bindings/<sha256(S)>` = `{ session, active: { principal, revision, opId, destination } | null, prepared: { opId, revision } | null }`, the mutable pointer;
  - `respondent-binding-history/<sha256(S)>:<n>`, the immutable descriptor of revision n, written once at activation;
  - `revision` increases by one on each activation.

  The console holds only its items' states and the tombstone `continuation-ops/<opId>`.

### 4.4 Rebinding: proving authority over the session

Owning an item doesn't establish ownership of the session embedded in it: a claim of an item carrying someone else's session would otherwise seize that response. A rebinding of session S therefore requires the checks below. **As merged, they are split across the two stores** (the api's C0 register to C4 activate, the console's C1 allocate, C3 finalize and C5 unlock; the api's `docs/c4-continuation-race-review.md` §5): the api checks the binding, the revision and the source and destination principals in its own transactions, and records the operation; the console proves the source item's holder at C1. What follows states the requirement; the api's contract is authoritative where they differ:
1. **Current authority over S, verified:**
   - with a binding record, its full `principal` equals the verified source principal, including the workspace for a free-plan principal, and its `itemId` names the source item carrying S. A previously continued item T may legitimately carry S different from T's id when that binding proves it;
   - without one, S equals the id of the source item, held uniquely by the verified source principal (no other holder anywhere, and not ambiguous). For a claim, that principal includes the workspace being claimed;
   - a source item whose program carries a session different from its own id **without a matching current binding** can't prove authority over S. Its continuation is **refused**, and **nothing is created for that item**. The claim result lists it as "can't continue this response", and offers one explicit action, "Start a new response", which makes a fresh unanswered reconstruction (§4.1) only when chosen. Its answers are never discarded silently. The source item stays as it is, with its history.
2. **Action proof:** for a claim, the claim token verifies, the workspace (`sessionNamespace`) matches, and the source item belongs to it, as today. For a future transfer, the authenticated caller must be the current respondent principal and the request must name the destination principal explicitly. The claim caller's user principal and the free-plan source principal are distinct, and both are checked in their roles.
3. **The revision is unchanged:** the binding's `revision` (or its absence) equals what was read at the start, so the transaction fails if anyone rebound S meanwhile.

**As implemented in the console** (`continuation-console.ts`, `continuation-driver.ts`):
- The source item's holder is checked at C1 against the principal the api builds from the same verified respondent (the driver derives both principals by the api's rule). The source must be the only item with its id, carry S as its established `respondentSession`, be unlocked and not generating, be at the registered version (its `updated`), and still hold the task whose program (carrying S once) the destination copies. The destination is a new item of a **user** principal; a free-plan destination is refused before C0.
- Items in a continuation carry `continuation = { state, opId, namespace }` and refuse answers, regenerations and edits; a read-only source may only be archived once its operation completed. A pending destination isn't posted to the api until C5 unlocks it.
- Console operation records are `<ns>continuation-ops/<sha256(opId)>`, in the namespace C0 returned.
- A recovery runner (`continuation-recovery.ts`) finishes what a client left, one bounded pass per call, by lifecycle §7's rows, with two role-scoped clients (recovery: discovery, status, activate, guarded abandoned cancel; console: C3a and settlement). Nothing schedules it yet; its index prerequisites are in its header.
- Parent claim orchestration (`continuation-claims.ts`) continues a free-plan workspace's L0182 responses only, under a stable action id from the frontend: a create-only registration bound to the installation, the destination principal, the attested workspace and the request digest, with the source list and each source's input frozen; children have deterministic opIds and terminal outcomes written once. Not wired: the claim page still uses the existing copy path and its whole-workspace refusal.
- Ordinary reads don't show a destination until C5 unlocks it, nor ever once it is cancelled: every item listing, count and name or tag list leaves it out (before paging), and a read by id answers not found, before any re-post. Sources stay visible. This follows the stored state whatever `RESPONDENT_SESSIONS` says, and is console visibility only: authority at ready and the api's submission rules are unchanged.

**Retry, replay and concurrency:**
- **Idempotent per item, through immutable records.** Each item continuation has an `opId`. A workspace claim can contain several items, so its claim id identifies the parent request; stable child operation ids identify each source item. Two items never compete for the same operation-record key.
  - The api writes a create-only `respondent-operations/<sha256(opId)>` at C0, with the request digest (session, source item and version, expected revision, source and destination principals, and the action proof), and completes it with its result at C4.
  - A replay of `opId` reads **that record**, never the current binding. If the caller principal and request digest match, it returns the recorded result and writes nothing. Otherwise it is refused (`operation-mismatch`).
  - Authentication and the replay check come before checking current binding ownership. The original request and expected revision are retained for retry, never reconstructed from a later binding. Replaying a completed operation grants no new authority.
  - The parent claim records its original source-item set and stable child ids once. A retry resumes that same set, reuses completed child results, and processes only unfinished children. It does not discover newly added source items or mint different child ids on replay. Refused items remain refused; choosing "Start a new response" is a new request.
  - Server-generated destination item ids are allocated once and retained for the operation. They are results, not freshly generated inputs to the replay digest. A changed destination principal or other caller-selected input is an operation mismatch.
  - So a replay still answers correctly after a later rebinding has replaced the binding's `opId`.
- **Concurrent claims of one session:** both read revision n. One commits n+1; the other's transaction fails its revision check, re-reads, finds a binding it doesn't own, and is refused (the api's `revision-changed` or `respondent-continuing`), with no partial write.
- **A transaction that fails for a transient reason** is retried with the same `opId`. Because the operation record is written only with the rebinding, a retry either finds it (replay) or performs the rebinding once.
- **A refused rebinding** creates nothing for that item; "Start a new response" is a separate, explicit request with its own `opId`.
- **After a successful continuation:** the source item is marked **read-only**. A claimed trial item stays, with its history, until it expires, and can't be answered or regenerated further.

### 4.5 Path by path, after the change

| Path | Respondent-bound (L0182) | Other languages |
|---|---|---|
| Console chat generation, MCP create/update, editor | fold the item's `respondentSession` | unchanged |
| Copy | fresh reconstruction (4.1), or refused | unchanged |
| Share | recipient gets a fresh reconstruction; "share for viewing" shows the answered original | unchanged |
| Free-plan claim | rebinding (4.4); the program, answers and `respondentSession = S` kept; source read-only. If the session can't be proved: refused for that item, with "Start a new response" offered | unchanged |
| Transfer (future) | the same as claim | not applicable |
| Eval, ordinary runs | each run creates its own item, a fresh session | unchanged |
| Eval, stability tests | an explicit option reuses a named session, declared in the test | unchanged |
| MCP `create_item` from `get_spec` | a new respondent; `get_spec` is survey-only by default | unchanged |

## 5. Acceptance tests (when implemented)

- **Fresh copies:**
  - Copy, Share and an ordinary eval run of a supported L0182 item produce a new item with its own session, no `response`, empty `help`, no `spec`, and a different task;
  - a named version is preserved byte for byte;
  - a multi-survey or otherwise unsupported program is refused with a reason, and nothing is created.
- **Answered copy:** the result is unanswered; the source's response, task, session, transcript and recipe are unchanged.
- **Revisions:**
  - stable session for an ordinary item, and for a claimed item: claim → console regenerate → MCP `update_item` keeps S;
  - a historical copy (program session S ≠ item id, no `respondentSession`) has its revision refused until resolved, and its session is never switched to the item id;
  - an existing sessionless program gets no implicit session or fresh draw under its answers; its revision is refused until an explicit decision, while its saved program and history stay unchanged;
  - a generated or edited program with a literal session different from the item's, no `session-id`, or two of them, is refused and not stored.
- **Authority separation:** item authority and C5 capture decisions are byte-identical before and after. Respondent authority is asked only for unbound sessions; a bound one is decided by the api's own binding.
- **Free-plan workspaces:**
  - workspace A cannot submit for workspace B's session, though both share one uid;
  - a free-plan call with no attested workspace can't submit;
  - a free-plan authority record with no valid workspace never falls back to user authority;
  - a workspace in a request body, a user token or a program is ignored.
- **Route authentication:** right audience with an unlisted caller → refused; listed caller with the wrong audience → refused.
- **Rebinding:**
  - refused for a session the caller has no verified authority over, including a claimed item carrying another item's session;
  - a continued item T with a matching binding for S can be transferred again, keeping S; an unrelated copy cannot use that binding;
  - concurrent claims of one session: exactly one wins and the other is refused;
  - a replayed `opId` is a no-op that returns the first result;
  - **claim A → transfer B → replay A** returns A's recorded result and leaves B's binding and authority unchanged; a replay with a different caller or request is refused `operation-mismatch`;
  - a claim containing two source items writes separate child operation records; retrying after one item commits resumes the other without duplicate items, bindings or history. Its source set and destination ids remain stable on replay;
  - an unprovable claim creates nothing for that item, and only an explicit "Start a new response" creates the fresh copy;
  - a revision change between read and write fails the transaction;
  - the source becomes read-only after the claim.
- **No path** (MCP, REST, a program) can write a binding or `respondentSession`.
- Non-respondent-bound languages behave exactly as today.
- No existing item, task or session changes when this ships.

## 6. Rollout

Console only, behind a flag per path (session field and folding, Copy, Share, claim rebinding, eval). Each ships and is verified on its own, and the session field and folding ship first. No backfill, and no rewriting of history. The respondent-authority lookup is inert until C4's identity decision adopts it.

The validation rules would newly refuse revisions of historical copies, sessionless programs and programs with several sessions. That compatibility cost must be considered with C4's open decisions before implementation is approved. This proposal does not change the kernel's support for such programs or decide C4's sessionless and input-dependent identity policies. Adopting the respondent principal and frontend attestation in C4's backend plan remains a separate docs change before its API slice.

## 7. Choices (decided by the owner, 2026-11-25)

1. **Fresh copies:** canonical reconstruction with strict validation initially; provenance can follow.
2. **Answered copies:** "start a new response".
3. **`get_spec`** for an answered L0182 item: survey-only by default.
4. **After a claim:** the source becomes read-only, keeping its history.
5. **Eval:** fresh sessions for ordinary runs; explicit session reuse for stability tests.
