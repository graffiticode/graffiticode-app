# The graffiticode api's continuation routes, for tests only

A verbatim snapshot of seven files from `graffiticode/graffiticode` at
`2d80020b5b6e700f54848b9b64175669e45caa0d` (the merge of #499, the api half of C4's protocol (c)).
`MANIFEST.json` records each file's source path, byte count and sha256; `../../c4-api.ts` checks
every one before it loads them, and refuses to run on any difference.

| File | Why |
|---|---|
| `packages/api/src/routes/continuations.js` | the internal routes: caller roles, C0's credentials and proofs, the response envelope |
| `packages/api/src/continuations.js` | the store: every step's transaction |
| `packages/api/src/assignments.js` | the shared encodings (canonical, principals, refs, pins, the operation index) |
| `packages/api/src/respondent.js` | `principalOf`, the attested-workspace and caller-identity headers |
| `packages/api/src/errors/http.js` | `UnavailableError` (the auth service unavailable) |
| `packages/api/src/storage/firebase.js` | the `admin` handle the store uses (`FieldValue`, `FieldPath`) |
| `packages/common/src/failures.ts` | `classify`, which maps each refusal reason to its status |

`c4-api.ts` serves the routes on loopback with Express over the Firestore emulator, in the
`demo-c4-api` project (the console's tests use `demo-baseline`). It resolves the api's
`@graffiticode/common/failures` import to the snapshot's own copy, and runs under this
repository's `express` and `firebase-admin` (the api at that commit declares `express ^4.18.2`
and `firebase-admin ^11.10.0`). Only Google's ID-token verifier and the auth service's token
check are stubbed; the transactions, refusals and responses are the api's.

To refresh it at another commit, copy the same paths with `git show <commit>:<path>`, rewrite
`MANIFEST.json`, and update the pinned commit in `c4-api.ts`: a deliberate, reviewed change.
Nothing here is built, deployed or imported by production code.
