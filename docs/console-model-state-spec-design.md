# Console Model, State, and Spec: proposed design

**Status:** Proposal; no implementation changes are included.

**Date:** 2026-12-07

## 1. Decision

Give the editor and preview panels separate tab groups:

- **Editor:** Help · Code · Model · Spec
- **Preview:** Form · State

Rename the editor's Data tab to Model and make it inspect the actual compiler output. Add State to the preview panel beside Form, with Form selected by default. Form and State inspect the same runtime instance; switching between them changes only the presentation.

Keep Spec's original meaning: a platform-neutral English interpretation of the Model. For a model that leaves work to the interpreter, Spec describes the defined computation and behavior rather than a particular execution's results.

This arrangement also allows Model and State to be visible at the same time, one in each panel.

## 2. Why the interpreter changes the design

Before the interpreter, the compiled model also served as the result consumed by the form. A data viewer and an English interpretation of that model could describe the authored definition and the visible result without distinguishing them.

A non-identity interpreter separates those meanings. Compilation can produce a plan; interpretation evaluates it against runtime inputs, resolves external data, produces a presentation, or carries out explicitly requested operations. The model can stay unchanged while the runtime result changes.

An identity interpreter remains a valid case. Model and State may contain equivalent data, without an independent execution or run record. The two tabs distinguish the origin and role of the data even when their values coincide.

## 3. Current implementation

These observations describe the checked source, not deployment status.

### Data is currently a result fetch

The editor's [DataPanel](../packages/console/src/components/DataPanel.tsx) uses [useItemData](../packages/console/src/hooks/use-item-data.ts) to fetch data for the current task ID. It displays that data through the L0012 data viewer with a no-op `apply` function.

The browser [getData fetcher](../packages/console/src/utils/swr/fetchers.ts) calls the console's GraphQL `data` query. That query ultimately reads backend `/data`. For interpreter-enabled languages, that backend path can return interpreted output. It is therefore not a dedicated compiler-model inspection path, despite names and comments that still refer to compiled data.

The Data tab also does not subscribe to the preview's live runtime snapshot. The preview can be opened through a connection, while the editor's DataPanel is currently given only the task ID and user. Those views can consequently resolve different data.

### The preview already reports runtime changes

[FormIFrame](../packages/console/src/components/FormIFrame.tsx) receives `data-updated` messages and passes their data to [Gallery](../packages/console/src/components/gallery.tsx), where it is held as `formData`. Gallery does not pass that snapshot into the editor's Data tab.

This bridge is a starting point for State inspection, not a complete interpreter-state contract. Its payload can contain browser edits and local interaction state; it does not establish what an interpreter has durably stored. The shared View can also distinguish its live data from the data used to seed an uncontrolled form.

Gallery currently recompiles non-empty form updates. Runtime observation must be separated from that action path when adding the inspector; receiving or displaying an inspection snapshot must not itself request another compile or interpretation.

### Spec currently mixes definition and result

[generateSpec](../packages/core/src/lib/spec-generation-service.ts) combines the task's source with data returned by [getApiData](../packages/core/src/lib/api.ts), which reads backend `/data`. It treats that data as compiler-derived enrichment.

[The Spec cache](../packages/core/src/spec.ts) follows task identity, a spec-generation version, and the selected text-generation model. [SpecPanel](../packages/console/src/components/SpecPanel.tsx) also keys its client cache by item and task.

Once `/data` can return a changing interpreted result, this can mix a stable definition with a runtime observation and cache the prose as though the observation were fixed by the task.

## 4. What each view means

### Model

Model shows the actual output of compilation under the relevant compiler revision and configuration. It may contain an already evaluated value or a plan that accepts runtime input.

The viewer is read-only. Inspecting the model does not invoke the interpreter or execute its effect intents. Renaming Data alone is insufficient: the backing read must explicitly return the compiler model rather than use the existing result-oriented `/data` path.

For a composed item, each stage has its own model. The initial view can show the head model, with stage inspection added as needed. It must identify which stage is shown rather than present the final interpreted chain result as a single compiler model.

### Spec

Spec is an English interpretation of what the model defines, using the language semantics needed to understand that model.

- For a value model, it describes the defined content or value.
- For a plan model, it describes the computation, required inputs, external dependencies, conditions, and possible behavior represented by that plan.

Spec preserves authored content and constraints. Where a value depends on runtime input or an external observation, it describes that dependency instead of silently resolving it through a live interpreter call. It does not assert that an operation has succeeded merely because the model defines it.

Spec remains in the editor beside Code and Model. It does not change because a run advances, a dataset refreshes, or a presentation credential expires, unless the definition or relevant language semantics have changed.

If an English interpretation of State is added later, call it Description or Report and bind it to a particular snapshot. That is a separate feature from Spec.

### State

State shows the current observable runtime data behind this preview. It shares the preview's item, task, connection or publication context where applicable, and selected execution when one exists.

The primary distinction is between the compiled definition and its current runtime realization. State is not a dump of the interpreter's private memory, workflow checkpoints, or event store.

Three related objects may exist:

1. The interpreter's authoritative execution state.
2. The form-facing result or projection produced from it.
3. Browser data that includes pending local edits or responses.

They must not be treated as interchangeable. The initial State inspector targets the observable runtime data exposed through the preview. If it shows pending browser edits as well as the last accepted interpreter result, identify their status and origin. Do not imply that an unsaved edit is durably stored.

Inspecting internal authoritative state would require a separate authorized backend contract. The existing iframe messages cannot provide that guarantee.

### Form

Form is the language-specific visual presentation of the current runtime experience. It remains the default preview tab and retains its existing interaction behavior.

Form and State are sibling views of the same instance. State must not create a second instance or independently interpret the model just to populate its display, since that could produce data different from the visible form.

## 5. Preview behavior

### Preserve the running instance

Keep the form mounted while State is selected. Switching tabs must preserve answers, pending edits, selection, and other browser state. It must not reload the iframe, restart execution, or reinitialize an embedded assessment.

The runtime continues to report updates while State is visible. State displays those updates using a read-only expandable data viewer and offers Copy JSON for the displayed data. Copying should serialize the snapshot rather than depend on selecting rendered DOM text.

If the preview is intentionally paused or displays an earlier snapshot, show that condition. Do not label an earlier snapshot as current after an update fails.

### Keep identity and ordering explicit

Own the selected preview context and its observable snapshots together, in Gallery or a dedicated preview controller. Pass snapshots into a presentation-only StatePanel.

Snapshot handling must associate updates with the active preview instance and its task and authority context. Include execution and version metadata when supported. Check message source and allowed origin, and discard updates from an old iframe or superseded selection.

Do not use a task ID alone to identify a runtime snapshot. The same model can have different results for different inputs, connections, executions, or viewers. Distinguish execution-state versions from presentation refresh ordering: refreshing a signed resource need not advance the underlying business state.

For languages that do not report a usable runtime snapshot, say that State inspection is unavailable. Do not fill the tab with the compiler model and label it runtime state.

### Represent absence and failure accurately

Distinguish waiting for an initial snapshot, a valid empty or null value, an unavailable inspection capability, and a failed update. If retaining an earlier snapshot after failure, label it as earlier data.

The State inspector uses the same authorized preview context as Form. Runtime data remains separate from saved item definitions and Spec caches; it is not automatically persisted onto the item as model data.

## 6. Examples

### Dynamic dataset

A program defines a dataset fetch and a grouping operation. Model contains the compiled definition of that computation. Spec explains the source, transformations, and runtime dependencies. State contains the rows and calculated values currently available to this preview. Form renders those values.

A refresh can change State and Form while leaving Model and Spec unchanged.

### Operation with an external effect

A model defines an attempt to save five items under specified conditions. Spec describes that operation and its constraints. Execution evidence may show that four items were saved and one failed; the runtime views report that outcome without rewriting Spec into a claim that all five were saved.

### Durable state with an expiring presentation

A workflow stores a document ID and an approval status. Its form-facing result also includes a signed document URL. Refreshing that URL changes the presentation snapshot without necessarily changing the authoritative workflow state. Neither change requires a different Spec of the workflow definition.

## 7. Implementation direction

1. **Introduce an explicit model inspection path.** Define how the frontend retrieves the actual compiled model, including its stage and revision identity. Do not repurpose `/data` in a way that changes existing form consumers' result contract.
2. **Make Spec depend on the definition.** Supply the actual model and relevant language semantics to generation. Source can remain supporting context. Remove dependence on a live interpreted result. Update cache identity to cover model/compiler identity and the relevant language and spec-generation revisions, retaining the existing text-generation configuration checks.
3. **Separate runtime observation from actions.** Define the preview snapshot contract and route updates independently of Gallery's compile callback. Preserve existing edit behavior deliberately rather than making inspection another action trigger.
4. **Add Form and State tabs to the preview.** Retain the form instance, share its context, and render its observable snapshot through StatePanel. Keep Code, Model, and Spec in the editor.
5. **Extend inspection as backend capabilities become available.** Add execution identity, versioned snapshots, and authorized run reads where supported. Basic preview inspection does not need to claim that durable execution inspection already exists.

The exact model-read API, snapshot message schema, and selection rule for multiple executions remain implementation decisions. The definition of each tab is settled by this proposal; those transport details must preserve it.

## 8. Acceptance criteria

- The editor offers Help, Code, Model, and Spec; the preview offers Form and State, defaulting to Form.
- Model displays compiler output, including for a language with a non-identity interpreter.
- Spec describes that model's content or defined behavior and does not incorporate changing runtime observations as fixed facts.
- A runtime-only change can update State and Form without changing Model or regenerating Spec.
- Switching between Form and State preserves the existing runtime instance and user input and initiates no business operation.
- State follows the same preview context, clearly distinguishes local edits when present, and rejects stale or unrelated updates.
- Empty data, unavailable inspection, and failures have distinct presentations; earlier snapshots are identified when retained.
- Identity languages work without manufacturing an execution record or pretending their matching Model and State are different values.
- Compilation, interpretation, and result-loading failures remain visible without substituting one kind of data for another.
