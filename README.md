# diff-faster

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/riyanbaruna18/diff-faster/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/riyanbaruna18/diff-faster/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in for make.fun's own [makefun-diff 1.0.0](https://make.fun/bounty/diff-speed-01-run-20261126), built for the make.fun bounty **"Diff two texts faster, 27 November 2026"**.

`solve.js` exports `run(input)`, which returns exactly the answer makefun-diff 1.0.0 returns for every input `{ old, new }` — the same line splitting, the same common prefix/suffix trim, the same Myers greedy search (deletion wins a tie, no edge-diagonal pruning), and the same patch rendering. `main.ts` is the harness driver: it reads every case from `/input/cases.json`, answers each one alone with `run`, and writes `/output/answers.json`.

## How it is faster

The reference spends most of its time in the Myers search, building one object per path and one linked-list node per line of the script. This entry removes that work:

- **Lines are interned to small integers** (one fresh `Map` per `run()` call), so the search compares ints instead of strings. A line's id is `intern(part) * 2 + (has newline ? 1 : 0)`, so two lines share an id only when both their content and their newline match.
- **The search keeps the furthest x per diagonal in flat `Int32Array` snapshots**, one per depth `d`, laid out back to back and compact (depth `d` holds `d + 1` entries, starting at index `d*(d+1)/2`, diagonal `k = 2t - d` at slot `t`). No per-path objects, no linked lists, no GC churn. The snapshot storage is one scratch buffer reused across calls — every slot the search or the backtrack reads was written by the same call, so no answer, line, or result is ever carried from one case to the next.
- **The edit script is rebuilt by walking the snapshots backwards**, recomputing each step's choice from the stored V values exactly as the forward pass chose it, so the script is byte-identical to the reference's.

## Results

On the kit's practice set (4 cases, 21,584–31,524 lines each, edit distance ~3,500–4,000):

| entry | ms per set | correct |
| --- | --- | --- |
| makefun-diff 1.0.0 (house baseline) | ~1,263 | 4/4 |
| diff-faster (this repo) | ~468 | 4/4 |

About **2.7× faster** than the house baseline on the same machine. Also verified byte-identical to the reference on ~9,500 fuzz cases (edge cases: empty texts, no trailing newline, CRLF, unicode, identical texts, repeated-line runs, swaps, moved blocks).

## Run it

```sh
node main.ts   # reads $MAKEFUN_INPUT_DIR/cases.json, writes $MAKEFUN_OUTPUT_DIR/answers.json
```

Node 22, JavaScript/TypeScript only, no dependencies, nothing installed before the program runs.
