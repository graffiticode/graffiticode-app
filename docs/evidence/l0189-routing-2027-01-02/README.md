# L0189 routing decision, 2027-01-02

Use `openai+quality` first and `openai+balanced` as fallback. Both measured
models passed the gate of at least 35 graph-exact complete runs out of 38.
They tied at 37/38; sol was faster. The routing implementation retains distinct
tiers within a provider, so the fallback actually attempts terra after an
eligible sol failure. It restarts generation and keeps the existing two-attempt
limit, budgets, error policy, explicit model pins and operator overrides.

| Routing entry | Exact model ID | Graph-exact | First-pass compile | Two-turn holdouts | p50 / p90 | Mean cost/run |
| --- | --- | --- | --- | --- | --- | --- |
| `openai+quality` | `gpt-5.6-sol` | 37/38 | 38/38 | 8/8 | 2.967 / 5.621 s | $0.010664 |
| `openai+balanced` | `gpt-5.6-terra` | 37/38 | 37/38 | 8/8 | 3.876 / 7.391 s | $0.004498 |
| `openai+fast` (not selected) | `gpt-5.6-luna` | 30/38 | 33/38 | 8/8 | 3.933 / 6.372 s | $0.002841 |

Latency uses the interpolated percentiles stored in each JSON summary, rather
than the nearest-order-statistic rounding in the original operator table. Costs
are the saved harness estimates. A first-pass compile alone is insufficient: a
graph pass requires every user turn to compile first-pass and match the expected
graph meaning. The sol miss was a field/scope error; terra's miss needed a fix
round. Luna missed the gate. No new model evaluation was run for this PR.

## Exact evaluation settings

The two `chunk*.json` files are the original saved results, copied without
changes. Their recorded arguments are authoritative:

- Language `0189`; cases `packages/console/data/model-eval/0189.json` at commit
  `ea47bb39d2fb54638053ed0bd7b8e4112e5aefd8`: 19 cases, including four two-turn
  holdouts, two trials per model (38 complete case-trials). Each follow-up edits
  that model's own previous answer. The graph scorer covers fields, membership,
  containment, endpoints, inference and preservation.
- Dialect fingerprint `e4c0de2ef4fe`, 16,295 bytes. Holdout enforcement enabled;
  `allowLeak=false`, `allowEmptyCorpus=false`, `holdoutOnly=false`.
- `limit=3` retrieved examples, `converge=1`, `efforts=[]`; no explicit thinking
  override. No per-language effort is added by the new routing entry.
- `judge=false`, `calibrate=false`, `panel=false`, `stamp=true`;
  `setDir=data/model-eval`, `labelsDir=data/model-eval/labels`.
- Chunk 2 pins `gpt-5.6-sol,gpt-5.6-terra`; chunk 3 pins `gpt-5.6-luna`.
  An explicit model pin disables provider/model failover during evaluation.

Source-derived request defaults, rather than separately observed wire settings:
the harness calls generation with temperature 0.2 and the default 16,384 output
token budget; the GPT-5.6 request builder omits temperature and leaves reasoning
effort at the provider default. It uses the streaming OpenAI Responses API with
`store=false`. The saved argument objects contain no effort variants.

Equivalent commands reconstructed from the saved arguments (not a claim that
the historical shell command was recorded):

```sh
cd packages/console
npm run eval -- --lang 0189 --models gpt-5.6-sol,gpt-5.6-terra --trials 2 --limit 3 --converge 1
npm run eval -- --lang 0189 --models gpt-5.6-luna --trials 2 --limit 3 --converge 1
```

`python3 verify.py` checks the preserved hashes and recomputes the graph and
compile counts offline. It never reads credentials or invokes a model.

## Anthropic remains unmeasured

`VOID-chunk1-anthropic-401.partial.jsonl` is retained byte for byte as refusal
evidence. It contains 38 `claude-opus-5` attempts and 38 `claude-sonnet-5`
attempts, all authentication refusals (401), with zero recorded generation cost.
All 76 are excluded from model-quality rates and latency/cost comparisons.
These are authentication outcomes, not failed quality cases.

The `anthropic+fast` alias is `claude-haiku-4-5-20251001`; it was deferred and has
no attempted comparison here. For completeness, `anthropic+quality` resolves to
`claude-opus-5`, and `anthropic+balanced` to `claude-sonnet-5`.

- [ ] Once a working Anthropic credential is available, complete the comparison
  using the same cases, dialect and evaluation settings, then reconsider the
  fallback. A same-provider fallback does not protect against an OpenAI-wide
  outage. No credential repair or further evaluation is included in this PR.

## Release boundary

This PR changes routing and records its measured basis. Merge and release remain
separate decisions. The post-release corpus ping in the repository guidance
still belongs to a separately approved release; none was run here.

Local PR validation used Node 24.12.0 with existing dependencies: core build;
core tests 354 passed, five existing installation-profile integration skips;
console tests 471 passed; console lint and typecheck passed. The new five-test
routing suite includes actual generation through a mocked transport, checking
sol then terra, fatal errors, pinned models and disabled fallback. The first
console test invocation stopped before tests because the sandbox refused tsx's
local IPC socket; its authorized rerun passed. CI on the repository's Node 22
remains required before merge.
