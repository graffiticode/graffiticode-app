"""Verify preserved evidence and report measured counts; no network or credentials."""
import hashlib
import json
from pathlib import Path

root = Path(__file__).resolve().parent
for line in (root / "SHA256SUMS").read_text().splitlines():
    digest, name = line.split("  ", 1)
    assert hashlib.sha256((root / name).read_bytes()).hexdigest() == digest, name

expected = {"gpt-5.6-sol": (37, 38), "gpt-5.6-terra": (37, 37), "gpt-5.6-luna": (30, 33)}
seen = set()
for name in ["chunk2-2027-01-02T01-05-47-065Z.json", "chunk3-2027-01-02T01-11-43-660Z.json"]:
    record = json.loads((root / name).read_bytes())
    assert record["holdout"] == "enforced"
    assert record["args"]["trials"] == 2 and record["args"]["efforts"] == []
    for summary in record["summary"]:
        model = summary["model"]
        assert model not in seen
        seen.add(model)
        runs = [r for r in record["runs"] if r["model"] == model]
        assert len(runs) == 38 and all(r["graphRequired"] for r in runs)
        counts = (sum(r.get("graph", {}).get("pass") is True for r in runs), sum(r["firstPass"] is True for r in runs))
        assert counts == expected[model], (model, counts)
        print(f"{model}: graph={counts[0]}/38 firstPass={counts[1]}/38 gate={'PASS' if counts[0] >= 35 else 'FAIL'}")
assert seen == set(expected)

refused = [json.loads(line) for line in (root / "VOID-chunk1-anthropic-401.partial.jsonl").read_text().splitlines()]
assert len(refused) == 76
for model in ["claude-opus-5", "claude-sonnet-5"]:
    rows = [r for r in refused if r["model"] == model]
    assert len(rows) == 38 and all("401" in r.get("error", "") and r["cost"] == 0 for r in rows)
print("Anthropic: 76 authentication refusals preserved; excluded from quality comparisons; Haiku deferred")
