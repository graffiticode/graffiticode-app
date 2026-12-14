# L0176 static assets (offline fixture)

Copied verbatim from the graffiticode repo's built L0176 static assets,
`languages/l0176/packages/core/dist/static/` (lexicon.json, template.gc, language-info.json,
scope.json, instructions.md), at `37075b0e`, so the baseline harness can parse L0176 programs,
including `save-to-itembank`, without the language service. Served by `h.setStaticDir("0176", …)`.
Used by `outbox-write-path.test.ts`. Not a release artifact; refresh by copying again.
