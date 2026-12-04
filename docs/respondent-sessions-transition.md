# Respondent sessions: the console's transition contract

**Status:** implemented behind `RESPONDENT_SESSIONS=on` (default off), 2026-12-01. It follows the C4 plan for L0182 (graffiticode repo, `docs/c4-identity-alternative.md`): first compile-only (#506), then, after the owner's 2026-12-01 correction, ordinary identity interpretation, live since 2026-12-03. Either way L0182 keeps its compiler's deterministic draw and the C4 continuation protocol is retired. This contract replaces the continuation parts of [respondent-sessions-proposal.md](respondent-sessions-proposal.md) §4.4 for the console. The merged C4 continuation code (the respondent-authority route, claim and transfer actions, console steps, locks and destination hiding, recovery) was removed 2026-12-03.

## The session

A survey response (L0182) folds a **session** into its program (`session-id`). The compiler's draw is keyed on the session, so the session decides which version of a survey its respondent sees.

The console stores it on the item as `respondentSession`. Only the server writes it, and it is decided from the item's **canonical task** (the API's copy of `item.taskId`), never from cached code or the label alone (`packages/core/src/respondent-session.ts`).

## What each action does

| Action | Session | Program |
|---|---|---|
| Revision (editor, generation, MCP update) | kept: the item's demonstrated session | must carry that session exactly once |
| Claim of a trial workspace | kept, when demonstrated (below) | the canonical program, unchanged |
| Copy, Share | new: the new item's own id | a fresh, unanswered response to the same survey version (`respondent-copy.ts`) |

**Revisions** keep the session the foundation demonstrates, and refuse anything else (`planSession`). No new identity is drawn for an existing response.

**Claim** (`claimFreePlanSession`) copies every item in the workspace, as it always has. It is authorized by the claim link and its workspace, unchanged. With the flag on, each item is classified from its canonical task before anything is copied (`claimPlan`):

- **Ordinary items** are copied as before.
- **A survey response with a demonstrated session** keeps it (`session-kept`). This is the case when:
  - its stored session is the one session its program carries; or
  - with none stored, its program carries its own id once, which is what a revision would establish; or
  - it has no program yet, so its session is its own id.

  The copy is the same response under a new holder, so a later revision keeps the session and the version it drew.
- **Any other survey response is copied without a session, and reported:**
  - `historical-copy`: its program carries another item's session;
  - `sessionless`: it carries none;
  - `unresolved`: it isn't one supported survey, or it carries several sessions;
  - `not-session-source`: its stored session isn't the one its program carries.

  Revisions of such a copy stay refused, as they are for its source. No session is drawn or invented for it, and answering again is a new response. The claim page says so.
- **Uncertain evidence refuses the whole claim** before anything is copied:
  - an unreadable task;
  - a label and task that disagree about being a survey;
  - a cached program with no task to prove it.

**Copy and Share** make a fresh, unanswered response, as wired in #157. They never carry the source's session or answers.

**With the flag off,** every path behaves as before: claims, Copy and Share never carry a session.

## Holding is not answering

An item's **holder** is the account it is stored under. A claim or a share changes the holder; a claim keeps the session. Neither proves who answered: the console has never recorded who wrote a response, and the compile-only plan doesn't add submission attribution. Nothing here treats an item's owner as its response's author.
