# Implementation plan: Console Model · State · Spec (rev 5)

Source design: `docs/console-model-state-spec-design.md` (2026-12-07). Review markers:
- Rev 2 resolved findings 1–7 (**[R1]**–**[R7]**).
- Rev 3 resolved the second review (**[S1]**–**[S5]**).
- Rev 4 resolved the third review (**[T1]**–**[T3]**).
- Rev 5 resolves the fourth review (**[U1]**–**[U3]**).

## Context

The editor's Data tab and Spec both read backend `/data`. Interpreters are now on for 18 languages, so `/data` returns the **interpreted, present-mode result**, not the compiler output. As a result:
- Data mislabels a runtime result as the model.
- Spec mixes the definition with a runtime observation and caches it by `taskId`.
- The preview's live runtime data can't be inspected anywhere.

Target:
- **Editor tabs:** Help · Code · **Model** · Spec.
- **Preview tabs:** **Form** · **State**, with Form as the default.
- Model is the true compiler output, or explicitly unavailable.
- Spec is derived from the model's definition.
- State shows only what the preview bridge can actually vouch for.

## Facts the plan relies on (verified)

**Backend**
- The model contract exists only for interpreter-active languages:
  - `interpreter.model()` calls the language's `POST /compile {code, data:{}, form:"model"}` and gets `{model, revision}`.
  - `kind` and `digest` are set in `interpretStage` (`graffiticode/packages/api/src/routes/data.js:467-576`); results are cached in `model-cache.js`.
- Compile-only stages use legacy `compile()` with upstream data (`data.js:628-639`), and getting that data can itself require interpretation.
- `/form` resolves `getBaseUrlForLanguage(lang)` and **redirects** to the language host (`routes/form.js:101-108`).
  - That host is the origin of iframe messages.
  - `lang` can be remapped, for example L0158 → L0176 under a generation (`:77-86`).
- Render grants are allowlisted for `/form` and `/data` only (`render-grant.js:37-40`).

**Shared View**
- The View lives in `graffiticode/languages/l0000/packages/view/src/view.tsx` and is bundled into each language's static assets.
- Its messages:
  - `onload` with an empty `data` (`:316`).
  - `data-updated` on every reducer version, starting with the initial `{}` before the load (`:328`).
  - `data-expired` (`:405`, `:424`).
- There is **no load-failure message**, and `data-updated` carries no status.

**Console editor**
- `components/Tabs.tsx:7-12` defines the tab list. The selected tab is persisted under `graffiticode:editor:tab` (`editor.tsx:87`).
- DataPanel stays mounted while hidden (`editor.tsx:299`). Its `onDataChange` callback feeds `compileErrors`, which drive the Code panel's error marks (`:305-318`, `:336`), and `compiledData` for chat (`:296`).
- The core readers unwrap `body.data` (`core/src/lib/task-api.ts:260` `readCompiledData`) and drop envelope errors.
  - `getApiData` (`core/src/lib/api.ts:250`) keeps them through `normalizeDataResponse`.

**Console preview**
- The preview has no tab bar (`gallery.tsx:1526-1545`). The iframe key is `form-${previewRun}` only (`:1558`), so the iframe is **reused across task navigation**.
- `FormIFrame.tsx:89-209` checks neither origin nor source.
- Each non-empty `formData` triggers a compile, whose result is used only for an opener window (`gallery.tsx:990-1014`).

**Spec**
- The SWR key in `SpecPanel` is `getSpec-${itemId}::${taskId}`, with `revalidateOnFocus: false`.
- The server cache is checked by `isSpecCacheHit` (`core/src/spec.ts:19-30`), using `taskId + SPEC_CACHE_VERSION(4) + model`.
- `withCompiledData` (`spec-generation-service.ts:259-274`) reads `paths`, the picker fields and the holes from the interpreted result. These are for L0177.

**Tests**
- `node:test` through tsx, with the glob `packages/console/src/lib/*.test.ts`.
- The JSDOM component-test pattern to copy is in `lib/data-panel-retry.test.ts`.

## Phasing

| PR | Repo | Depends on |
|---|---|---|
| B0: `/form/origin` route **[S5]** | graffiticode api | – |
| A1: Preview tabs, identity and hardening | app | B0 deployed |
| A2: View status protocol v2 | graffiticode (l0000 View, then language rebuilds) | – |
| A3: State consumes protocol v2 | app | A1, A2 deployed |
| B: `/model` route | graffiticode api | – |
| C: Model tab | app | B |
| D: Spec from the model | app (plus possibly the L0177 compiler) | C |

### PR B0: `GET /form/origin` (graffiticode/packages/api) [S5]

- **Inputs:** `id`, `lang`, `connection`, the same as `/form`.
- **Auth:** the same as `/form`.
- **Path:** shares the code with `/form` by factoring `resolveFormTarget(req)` out of `routes/form.js`, covering `getTasks`, the generation remap and `getBaseUrlForLanguage`. `/form` then redirects to the resolved target, and `/form/origin` returns `{origin}` from it.
- **Tests:** the returned origin matches the `/form` redirect origin, including the L0158 → L0176 remap and a connection.

Deploys happen only on explicit request, after checking C5d activation status.

---

### PR A1: Form · State tabs, preview identity, message hardening (app/console)

1. **Preview context and iframe identity [R3].**
   - Define `previewContext = {itemId, taskId, lang, connectionId, audience: user.uid, previewRun}` in Gallery.
   - Key `FormView` by a stable hash of the whole context. Any change to the context mounts a **new** iframe.
   - Switching tabs doesn't change the key: the State tab hides the form with CSS and never unmounts it.
   - A new iframe element has a new `contentWindow`, so a message from the old document fails the source check below.
   - Copies that share a `taskId` differ by `itemId` and audience.
2. **Message intake [R1].** `FormIFrame` accepts a message only when both checks pass:
   - `event.source === iframeRef.current?.contentWindow`
   - `event.origin === allowedFormOrigin`
3. **`allowedFormOrigin` is resolved before the iframe mounts [S3].**
   - `FormView` fetches `/form/origin` (PR B0) for the `previewContext`, alongside the access token it already waits for. The fetch uses the existing auth'd API client, and the SWR key includes the context and audience.
   - The iframe is rendered only after the origin resolves, so no snapshot can be emitted before verification is in place, and no replay is needed.
   - **If the origin request fails,** the iframe still mounts and Form is unaffected. State shows "unavailable: can't verify form origin", and inspection messages are ignored for the life of that iframe.
   - The focus messages keep their current behavior.
4. **Separate observation from action.**
   - Gallery's compile effect runs only when `openerWindowRef` or `editorOrigin` is set. This keeps today's behavior, because in other cases the result is discarded.
   - Inspection never calls `compile`.
   - `formData` resets when the context changes.
5. **Snapshot store** (`hooks/use-preview-snapshot.ts`, owned by Gallery). It holds `{contextKey, data, seq, receivedAt, expired}`. **[R5] With protocol v1 it claims only what the bridge says:**
   - Before any `data-updated` arrives, State shows "No data reported by the form yet."
   - After one arrives, State shows the latest data the form reported, with an origin note: "Reported by the form; may include unsaved edits; load success or failure isn't reported by this form."
   - `{}` and `null` are shown as reported values. They are **not** labeled "valid empty", because the View's initial `{}` is indistinguishable from an empty result.
   - On `data-expired`, the snapshot is marked "Presentation expired at …".
   - There is no "failed update" state in v1, because the bridge can't signal one.
6. **`StatePanel.tsx`** is presentation-only.
   - It uses the read-only L0012 viewer with `apply: () => {}`.
   - It has a status line and **Copy JSON** (`navigator.clipboard.writeText(JSON.stringify(data, null, 2))`).
7. **Preview header** shows Form | State. The default is Form, persisted under `graffiticode:preview:tab`.
8. **Tests** (`src/lib/preview-snapshot.test.ts`, `src/lib/state-panel.test.ts`):
   - Wrong source is rejected.
   - Wrong origin is rejected.
   - A message from the old iframe after a context change is rejected.
   - A copy with the same `taskId` but a different `itemId` gets a new iframe.
   - **[S3]** With a delayed origin response and a fake form that emits exactly once after it loads:
     - The iframe isn't mounted before the origin resolves.
     - The single snapshot is captured.
     - When the origin fails, Form still mounts and State reads "unverified".
   - Switching tabs keeps the same iframe node.
   - State triggers no `compile`.
   - The v1 status strings make no claim beyond what was reported.

### PR A2: View status protocol v2 (graffiticode `languages/l0000/packages/view`) [R5]

1. **Add `view-status` messages**, posted to `targetOrigin`:
   - `{type:"view-status", v:2, phase:"loading"}` on mount.
   - After `initializeFrom`, a `phase` reflecting the envelope's diagnostics **[T3]**:
     - **`"loaded"`** when no diagnostic is blocking. Warning-only loads stay accepted, and the warnings are carried in `errors`.
       - **[U1] The message carries the committed snapshot itself:** `{type:"view-status", v:2, phase:"loaded", editSeq:0, data, errors}`.
       - It is emitted from the reducer's atomic `accepted` record (see 3 below). A `"loaded"` action records it, and bumps `acceptedCount`, even when the merge leaves the data unchanged and `version` stays put. That happens when the load is `{}` or `null`.
       - The host never has to wait for a second `data-updated`.
     - **`"load-diagnostics"`** with `errors` when any diagnostic is blocking. The load is posted even when `data` is null; no data is included, and the load is never accepted.
     - "Blocking" uses the same rule as `isBlocking` in `graffiticode-app/packages/core/src/lib/compile-problems.ts:63-70`: only `severity` `"warning"` or `"info"` doesn't block, and a missing severity blocks. Port it as a small local helper in the View, with a comment pointing at the source of truth.
   - `phase:"load-failed"` with the failure reason when the SWR load or reload fails.
   - `data-expired` stays as it is.
2. **Add fields to `data-updated`:** `{type, data, v:2, phase, version, editSeq, source:"load"|"edit"|"compiled"}`. This lets the host tell three things apart:
   - the `{}` posted before the load
   - loaded data
   - a local edit that the compile hasn't answered yet
   - Stay backward compatible: hosts that ignore the new fields still work.
3. **Report post-edit compile results [S4].** The View's recompile effect (`view.tsx:437-463`, where `compileSeq` is the edit sequence) reports each result.
   - **Accepted results are emitted from an atomic snapshot [T2] [U2]:**
     - **[V1] Keep the edit sequence separate from the request counter.**
       - When the compile effect starts a request, it captures `const editSeq = compileSeq`. `compileSeq` is the reducer's edit count, which the effect depends on.
       - The existing `seq = ++latestCompile.current` stays a **request counter** and is used only for the async path's cancellation and staleness check.
       - The captured `editSeq` travels with every outcome of that request: `apply({type:"compiled", args, editSeq})`, `update-result` `diagnostics`, and `update-result` `failed`.
       - The `"loaded"` action uses `editSeq: 0`.
     - **The reducer wrapper (`makeReducer`) records acceptance in the same transition as the merge.**
       - It sets `accepted = {editSeq, data: mergedData, kind: "load" | "compiled"}`, where `mergedData` is the merged result computed in that transition (`merge` at `view.tsx:178-181`).
       - It increments `acceptedCount`.
       - Both happen even when `mergedData` equals the previous data.
       - A later `"update"` / `"response"` changes `data` but never touches `accepted`.
     - **The reducer rejects a superseded acknowledgement.** A `"compiled"` action whose **captured `editSeq`** is lower than the state's current `compileSeq` is a no-op: no merge, no `accepted`, no count. It is never compared with the request counter.
       - This works alongside the existing check in the async path, and covers an edit that lands in the same batch before that check can see it.
       - Two edits batched into one render give `compileSeq = 2` and a single request with `editSeq = 2`, so that request's acknowledgement is accepted.
     - **An effect keyed on `acceptedCount` posts the stored record**, never `state.data`:
       - `update-result` (`outcome:"accepted"`, with `editSeq` and `data`) when `kind` is `compiled`.
       - The `phase:"loaded"` message when `kind` is `load`.
   - **Blocking diagnostics:** `outcome:"diagnostics", errors` is posted from the async path, with no data. A warning-only result counts as accepted, and the warnings are carried in `errors`.
   - **Request failure:** `outcome:"failed", reason` when the compile request throws.
   - Results dropped as superseded (a stale `seq`) are not posted. Only the latest edit's outcome is reported.
4. **Tests:** extend `l0000/packages/view/src/view.test.tsx`:
   - each phase, including a 200 response carrying `data:null` and a blocking diagnostic, which gives `load-diagnostics` and no accepted data
   - a warning-only load, which gives `loaded`
   - each update outcome
   - **[T2]** a compiler response that updates only part of the data: the accepted payload contains the merged data, with the untouched fields kept
   - a compiled result that equals the current data still posts `accepted` with the matching `editSeq`
   - a superseded compile posts nothing
   - **[U1]** successful `{}` and `null` loads each post `phase:"loaded"` once, with that data
   - **[U2]** an acceptance for edit *n*, followed in the same `act()` batch by local edit *n+1*:
     - The posted accepted payload has `editSeq: n` and excludes edit *n+1*'s change.
     - A `"compiled"` for *n* that is dispatched after edit *n+1* is rejected by the reducer.
   - **[V1]** Two edits batched into one `act()`:
     - They produce exactly one compile request, whose captured `editSeq` equals the reducer's `compileSeq` (2), while the request counter is 1.
     - Its success posts `update-result` `accepted` with `editSeq: 2`, and State leaves "pending".
     - The same request returning diagnostics or failing posts that outcome with `editSeq: 2`.
4. **Rollout:** rebuild and redeploy each language's static view bundle. Track which languages ship v2.

### PR A3: State on protocol v2 (app/console)

- When `view-status` v2 is seen for the context, State can distinguish:
  - waiting (loading)
  - loaded with an empty or null value
  - load failed, keeping any earlier snapshot labeled "earlier data"
  - expired
- **On `load-diagnostics` [T3]:** State shows the diagnostics and "No accepted data: the initial load had blocking errors". No `accepted` snapshot is created, and a later `data-updated` carrying the initial `{}` is not promoted to accepted.
- **The snapshot store keeps two values [S4]:**
  - `accepted`: the `data` and `editSeq` carried by the `phase:"loaded"` message or the latest `update-result accepted` **[U1]**. It is taken from those messages directly, never inferred from `data-updated`. An accepted record whose `editSeq` is older than the stored one is ignored.
  - `local`: the latest `data-updated` with `source:"edit"`.
- **How State displays them:**
  - When `local.editSeq` is newer than `accepted`, State shows **"Pending edit #n (not yet accepted)"** with the local data. The last accepted result is shown below, labeled with its sequence.
  - On `diagnostics` or `failed` for the latest edit, State shows the errors or the reason. The local data stays labeled "rejected edit", and the accepted result stays labeled "last accepted (earlier data)".
  - Nothing is ever described as durably stored. The bridge reports acceptance by a compile, not persistence.
- Forms without v2 keep the A1 v1 wording.
- **Tests:**
  - A status for each phase.
  - `load-diagnostics` produces no accepted snapshot.
  - A warning-only `loaded` produces an accepted snapshot that shows the warnings.
  - **[U1]** `loaded` carrying `{}`, and `loaded` carrying `null`, each produce an accepted empty snapshot.
  - An edit followed by accepted, by diagnostics, and by failed.
  - A pending edit shown alongside the accepted result.
  - A mix of v1 and v2.

### PR B: `/model` (and `/form/origin`) on the backend (graffiticode/packages/api)

1. **`GET /model?id=<chain>&stage=<n, default 0 = head>`** in a new `routes/model.js`.
   - **[R7]** It uses ordinary task-read auth (`req.auth.context`) only.
   - Do **not** add `/model` to `ALLOWED_PARAMS`.
   - Add a test asserting that a render-grant header gets 403 `render-grant-not-allowed`.
2. **Use only the pure model contract [R2].**
   - Factor `modelForStage(task, ctx)` out of `interpretStage`, so that `/data` and `/model` share `interpreter.model()` and `model-cache.js`.
   - If the stage's language is interpreter-active, return its model. That model is compiled with `data:{}`, independent of upstream stages and of any connection.
   - Otherwise, answer `available:false, reason:"model-inspection-unsupported"`.
     - There is **no** legacy-compile fallback.
     - It never calls `/interpret`.
     - It never compiles upstream stages.
3. **Response contract [R4].**
   - A request failure (auth, bad id, upstream unreachable) is a non-2xx error envelope, as `/data` does it.
   - Any completed inspection returns **HTTP 200** with:
     ```
     {status:"success", data:{available, reason?, lang, taskId, stage, stageCount,
       kind:"value"|"plan"|null, revision, digest, model /* null on blocking errors */,
       errors:[Diagnostic] /* compiler diagnostics, incl. blocking */}}
     ```
   - Diagnostics live **inside** `data`, so a reader that unwraps `body.data` can't drop them.
4. Leave `/data` unchanged. `/form/origin` ships separately, in B0.
6. **Tests:**
   - A value model (L0184).
   - A plan model (L0185), with no interpret or fetch spy calls.
   - A compile-only language, which is unavailable.
   - `stage=1` of a chain.
   - A 200 carrying blocking diagnostics with `model:null`.
   - A 4xx request failure.
   - The render-grant refusal.

### PR C: Model tab (app core + console)

1. **Core.**
   - Add `getApiModel({auth, id, stage})` in `core/src/lib/api.ts` and `readItemModel` in `core/src/tasks.ts`.
   - These return the **whole** `data` object, diagnostics included [R4].
   - They throw only on request failure.
2. **GraphQL** (`console/src/pages/api/index.ts`). Use typed metadata, with explicit JSON-string serialization for the open-ended payloads **[T1]**. This follows the schema's existing convention: there is no JSON scalar, and `data` / `itemData` return `JSON.stringify(...)` (`:662`, `:754`).
   ```graphql
   type ModelInspection { available: Boolean!, reason: String, lang: String, taskId: String!,
     stage: Int!, stageCount: Int!, kind: String, revision: String, digest: String,
     modelJson: String,      # JSON.stringify(model); null when model is null/absent
     diagnosticsJson: String! # JSON.stringify(diagnosticsOf(errors)); "[]" when none
   }
   model(id: String!, stage: Int): ModelInspection!
   ```
   - The resolver maps the core reader's object explicitly. It never relies on the default resolver for `model` or `errors`.
   - **Diagnostics need no new GraphQL `Diagnostic` type.**
     - The server normalizes them with `diagnosticsOf` (`core/src/lib/compile-problems.ts:57`) before serializing.
     - The client parses them and re-applies `diagnosticsOf`, as defense against malformed input.
     - The `Diagnostic` TypeScript type in `compile-problems.ts:16` is the contract.
   - **Client parsing lives in the `getModel` fetcher.** It returns `ModelInspectionResult = {...meta, model: modelJson === null ? null : JSON.parse(modelJson), diagnostics: Diagnostic[]}`. A JSON parse failure is a request failure, not a diagnostic.
   - **[U3] `diagnostics` is the only browser-facing name.** The fetcher, `useItemModel`, `ModelPanel`'s props and callback, the editor and the tests all use `diagnostics`. No browser type has an `errors` field. `errors` stays only in the backend `/model` envelope and the core reader.
   - **Resolver tests**, through a real `graphql()` execution of the schema:
     - A model object comes back as a parseable string.
     - A null model comes back as null.
     - Blocking diagnostics survive the round trip with `severity`, `from` and `to`.
     - An unavailable inspection gives `modelJson: null` and `diagnosticsJson: "[]"`.
3. **Client [S1].**
   - Add a `getModel` fetcher and `hooks/use-item-model.ts`, with `dataErrorRetry`.
   - The SWR key is partitioned by the authenticated audience: `[getModel::${user.uid}::${id}::${stage}, {user, id, stage}]`. Authorization and language overrides are per user.
   - When the user changes (sign-out, account switch), the editor drops the model entries for the previous `uid` with a `mutate` key filter.
   - With no signed-in user, the key is `null`, so nothing is fetched or served from cache.
   - Apply the same audience partition to the fallback `useItemData` key used for Code diagnostics.
4. **Rename `DataPanel` to `ModelPanel`.**
   - Its header shows `lang · stage k of n · kind · revision`.
   - When the model is unavailable, it says so (reason) and never shows `/data`.
   - A request failure appears in a `ProblemBanner`.
   - Diagnostics are shown in the panel.
5. **Code diagnostics.**
   - `compileErrors` comes from `ModelInspectionResult.diagnostics`, delivered through `ModelPanel`'s `onModelChange({model, diagnostics, identity})`, when inspection is available.
   - When it is unavailable, the editor keeps reading diagnostics from the existing `useItemData` path, **for error marks only**. That data is never shown as the model.
   - `compiledData` for chat is the model when available, and today's data otherwise. Label it accordingly in the chat context.
6. **Tabs.**
   - Rename `'Data'` to `'Model'` in `Tabs.tsx` and in the four `editor.tsx` checks.
   - Migrate a saved `"Data"` value to `"Model"`.
   - Copy All on Model serializes the JSON.
   - The `/tasks` page's Data tab and `CompilerTabs` are out of scope.
7. **Tests:**
   - Port `data-panel-retry.test.ts`.
   - **[U3]** End to end: a 200 response with blocking diagnostics goes through GraphQL `diagnosticsJson`, the fetcher's `diagnostics`, `onModelChange`, and the editor's `compileErrors`, and the positioned Code marks appear. The `ModelPanel` list shows them too.
   - A request failure goes to `ProblemBanner`.
   - The unavailable path still shows Code marks from the fallback.
   - The tab migration.
   - **[S1] Account change:** user A loads a model, and after switching to user B, A's model is never rendered. B's request is issued, and B's result or authorization error is what's shown.

### PR D: Spec from the model (app core)

1. **`generateSpec` reads `getApiModel({id: chain, stage: 0})`.**
   - Blocking diagnostics raise `SpecCompileFailedError`. A request failure raises `SpecDataUnavailableError`.
   - The prompt gets a `<MODEL kind=…>` block, with a size cap for plans, plus the source.
   - The directive says to describe dependencies, never resolve them, and never claim an effect succeeded.
   - **[S2] When model inspection is unsupported, Spec is unavailable.**
     - Raise a new `SpecUnavailableError("model-inspection-unsupported")`, and cache nothing.
     - Never generate from the source alone, because no pure validation path exists to enforce the compile-failure guard.
     - `SpecPanel` and MCP `get_spec` report "Spec isn't available for this language yet" (with the reason), not an error.
     - **This is a deliberate regression** for compile-only (legacy) languages. Today's catalog languages (L0175–L0187) are all interpreter-active and unaffected.
     - A source-only, visibly "unverified" description could be added later as a separate feature with its own contract.
2. **L0177's `<COMPILED_*>` blocks** come from the model.
   - If the L0177 plan doesn't carry `paths`, the picker fields and the holes, add them to its `form:"model"` output. They are definitional.
   - Never use a hidden interpret call.
   - Check with `console/scripts/check-0177-recipe.ts`.
3. **Server cache.**
   - Store `{modelDigest, revision, stage, langRevision}` with the spec, and bump `SPEC_CACHE_VERSION` to 5.
   - `isSpecCacheHit` also requires the current model digest and revision to match.
   - The existing text-model check stays.
4. **Client cache [R6].**
   - `SpecPanel`'s SWR key becomes `getSpec::${user.uid}::${itemId}::${taskId}::${digest}::${revision}`.
   - The editor passes the identity from `ModelPanel`'s inspection.
   - A new compiler revision for the same task therefore refetches Spec while it is mounted.
   - `SpecPanel` waits for the model identity before fetching. When inspection is unavailable, it shows the unavailable state without fetching.
5. **Tests:**
   - A runtime-only change (an L0185 refresh) is a cache hit, and the client key doesn't change.
   - A digest or revision change is a server miss and a client refetch.
   - Diagnostic and request-failure errors map correctly.
   - **[S2]** For a compile-only language:
     - `SpecUnavailableError` is raised.
     - Nothing is cached.
     - No text-generation call is made, even when the source parses.
   - MCP `get_spec` is unaffected.

## Critical files

- **App:**
  - `packages/console/src/components/{Tabs,editor,DataPanel→ModelPanel,StatePanel(new),gallery,FormIFrame,FormView,SpecPanel}.tsx`
  - `packages/console/src/hooks/{use-item-model,use-preview-snapshot}.ts` (new)
  - `packages/console/src/utils/swr/fetchers.ts`
  - `packages/console/src/pages/api/index.ts`
  - `packages/core/src/lib/{api,task-api,spec-generation-service}.ts`
  - `packages/core/src/{tasks,spec}.ts`
- **Backend:**
  - `packages/api/src/routes/{data,form,model(new)}.js`
  - `packages/api/src/model-cache.js`
  - `packages/api/src/render-grant.js` (test only)
  - `languages/l0000/packages/view/src/view.tsx`

## Required gates (every PR, before review)

Each PR runs its repo's lint, typecheck and tests, in addition to the tests planned for it.

**graffiticode-app (PRs A1, A3, C, D)**, from the repo root:
- `npm run lint`: `next lint` in console.
- `npm run typecheck`: builds core, then typechecks console, mcp-server, openapi-server and app.
- `npm test`: builds core, then tests core, console, mcp-server, openapi-server, app and the deploy tools.
- **Where new tests go:**
  - Console tests go in `packages/console/src/lib/*.test.ts`.
  - Core tests go in `packages/core/test/*.test.ts`, not `src/lib`. That is the core test glob.
- `packages/core` typechecks with `tsc -p tsconfig.json --noEmit`, which covers the new `getApiModel` and `readItemModel` types.
- MCP `get_spec` callers are covered by the root `typecheck` and `test`.

**graffiticode (PRs B0, B, A2):**
- Run `npm run build` first, so the `dist/` consumers are current. CLAUDE.md requires this.
- From the root: `npm run lint`, then `npm run typecheck` (checked against the `TS-MIGRATE` budgets in `scripts/ts-migrate-budget.json`; new files must not add budgeted suppressions), `npm run test:unit` and `npm run test:ci:emulated`.
- Register new api specs (`routes/model.spec.js`, `/form/origin`) in a target in `scripts/test-targets.json`. Any skip has to be allowlisted, or `check-skips.js` fails.
- Run `npm run test:compiled` if the api is among the compiled targets.
- `packages/api`: `npm run lint` (`eslint src/ tools/`).
- `languages/l0000/packages/view`: `npm run lint` (`eslint src embed`) and `npm test` (vitest).
- Each language view bundle that is rebuilt for A2 runs its own package lint and tests before redeploy.

## Verification

- All of the required gates above pass for each PR, in dependency order: B0 → A1 ‖ A2 → A3, then B → C → D.
- **Local console with a plan-model language (L0185):**
  - Model shows `kind=plan`, and State shows the reported rows.
  - A data refresh changes State and Form only; the Spec cache hits and its key doesn't change.
- **Form → State → Form:**
  - Form input persists.
  - No iframe reload and no `/compile` (Network tab).
- **Navigate to another task or to a copy of the item:** a new iframe, and no late messages from the old one are shown.
- **Compile-only language:**
  - Model says inspection is unsupported.
  - Code error marks still work.
  - Spec shows the unavailable state, and nothing is generated or cached.
- **Load with a blocking diagnostic in a v2 form:** State shows the diagnostics and no accepted data. It never shows an "empty" result.
- **Edit in a v2 form:** State shows "pending edit", then "accepted", with the full merged data. An edit that produces a compile error shows the diagnostics, with the last accepted result retained and labeled.
- **Switching accounts** in the console never shows the previous user's Model or Spec.
- **Compile error in an interpreter language:** a 200 response with diagnostics gives Code marks, Model shows the diagnostics, and Spec reports the compile failure.
- **Render grant on `/model`:** 403.
- **Older form bundle (v1)** shows the conservative wording. **A v2 bundle** shows distinct statuses for loading, empty, failed and expired.
