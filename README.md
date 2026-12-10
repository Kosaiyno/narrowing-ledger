# Narrowing Authorization Ledger

A standalone GenLayer Intelligent Contract. One judged question per transaction,
one deterministic consequence: a grant's active permission set can only shrink.

- **Contract:** `0x1B155bA953BBdBB2f8796Ecb28E72bDbCC14736e`
- **Explorer:** <https://explorer-studio.genlayer.com/address/0x1B155bA953BBdBB2f8796Ecb28E72bDbCC14736e>
- **Deploy tx:** `0xbfa358a528ccd55f7760d97601bf5b44286e23d0cfd3aeef6bb92ee3f9bb2c55`
- **Network:** GenLayer StudioNet, chain `61999`

## The mechanism, in plain terms

A grant has a frozen allowlist of permission tags (`scope`) and a working copy
(`active_scope`) that starts equal to it. Later, evidence may show that the
condition behind some of those tags no longer holds. The contract asks exactly
one question:

> Does this pinned evidence show that the original condition no longer fully
> holds for the claimed tags?

The adjudicator returns three things:

- a verdict: `STILL_FULL` | `PARTIAL_REVOKE` | `FULL_REVOKE` | `UNKNOWN`
- a `removed_tags` subset, drawn only from the claimed tags
- a verbatim quote from the evidence

Deterministic code then does one of these:

| Verdict | Code action |
|---|---|
| `STILL_FULL` | no change; audit event appended with `applied = false` |
| `PARTIAL_REVOKE` / `FULL_REVOKE` | `active_scope = active_scope − removed_tags`; `applied = true` |
| `UNKNOWN` | no change; `applied = false` |
| any validator mismatch | coerced to `UNKNOWN` before state logic, no change |

If subtraction empties `active_scope`, the grant becomes `FULLY_REVOKED`. That
state, and `SUPERSEDED`, are terminal.

**The only mutation of `active_scope` in the entire contract is that one
subtraction.** There is no add, union, insert, extend, or restore path. A larger
scope requires a new object: `issue_new_grant()` creates a new `grant_id` with
fresh evidence and a fresh frozen scope, and reads nothing from the predecessor's
scope or history.

## State design

```
Grant {
  grant_id, owner, scope[], active_scope[], condition_doc_url,
  status: ACTIVE | FULLY_REVOKED | SUPERSEDED,
  created_at, version, supersedes, history[]        # history capped at 128
}

NarrowingEvent {
  event_id, grant_id, evidence_url, claimed_removed_tags[],
  verdict, removed_tags[], verbatim_quote, applied,
  status_before, status_after, tx_timestamp, reason
}

NarrowingRequest {
  request_id, grant_id, evidence_url, claimed_removed_tags[],
  status: PENDING | FINALIZED | TIMED_OUT, submitted_at, expires_at
}
```

Storage: `grants`, `grants_by_owner`, `requests`, `request_ids_by_grant`,
`seen_requests`, plus monotonic `grant_sequence` and `request_sequence`.
`event_id` equals `request_id`, so a replay is keyed by the same identifier.

Invariants enforced in code:

1. `active_scope ⊆ scope`
2. `active_scope` changes only by subtraction
3. `removed_tags ⊆ claimed_removed_tags ⊆ scope ∩ active_scope`; anything else
   yields `UNKNOWN` and is never stored
4. `status == FULLY_REVOKED` exactly when `active_scope` is empty
5. terminal grants reject `submit_narrowing` before any fetch or model call
6. `applied == true` exactly when `active_scope` changed
7. history is append-only and bounded at 128 events; the durable
   `seen_requests` marker survives trimming, so replay stays a no-op

## Lifecycle

```
issue_new_grant(scope, condition_doc_url, supersedes)   -> grant_id
submit_narrowing(grant_id, evidence_url, claimed_tags)  -> request_id (PENDING)
judge_narrowing(request_id)                             -> event (applied / no-op)
finalize_timeout(request_id)                            -> UNKNOWN (permissionless)
```

Only the grant owner may submit narrowing. `judge_narrowing` and
`finalize_timeout` are permissionless for liveness. A pending request that is
not judged within 900 seconds resolves to `UNKNOWN` with no state change.

## How consensus validates more than the headline

The leader proposes `(verdict, removed_tags, quote)`. Acceptance requires exact
equality on the **verdict and the full tag subset**, not just the label.

Before any state moves, deterministic code independently enforces:

- closed verdict enum
- every tag is in `claimed`, in the frozen `scope`, and still active
- coherence: `STILL_FULL` ⇒ empty subset; `PARTIAL_REVOKE` ⇒ non-empty proper
  subset; `FULL_REVOKE` ⇒ the whole claimed set
- non-empty quote, at most 8,000 characters, and the quote must be found
  verbatim in each validator's own re-fetch of the pinned evidence

A label that disagrees with its own subset is downgraded to `UNKNOWN`. An
invented tag is `UNKNOWN`, never partially applied. Ambiguity can neither revoke
nor restore.

## Why this is not a reskin

| Prior mechanism | Its invariant | Difference here |
|---|---|---|
| Evidence Retraction Registry | evidence itself is valid/retracted/superseded | Evidence is only an input. The object is a permission set, changed by set subtraction. No allowlist, no subset, no monotone order there. |
| NexusDAG | invalidation propagates transitively along a dependency graph | There is no graph and no propagation. One grant, one frozen allowlist; removing one tag never implies another. |
| Delegated Task Handoff | authority moves laterally between parties | Nothing is transferred. The owner keeps the grant; only which actions it still covers changes. Authority moves down, not across. |
| Token Claim–Capability Coherence Gate | stateless binary comparison of a claim with code capabilities | This is stateful and per-tag, and the judged output mutates persistent state monotonically. Coherence is a snapshot; this is a ledger. |

Formally, for a fixed `grant_id`:

```
active_scope(t+1) = active_scope(t) − R(t),   R(t) ⊆ scope
```

No transition produces a superset. Widening is only a new object from
`issue_new_grant()`.

## Live demonstration

Fixtures are pinned to commit `19cf1d8a72048f6d459ae355e2e28bb9f19e778a` and
served from `raw.githubusercontent.com`. They are purpose-built synthetic
documents (`fixtures/*.md`), not real-world records.

| Case | Expected | Observed |
|---|---|---|
| `partial_narrow` | `PARTIAL_REVOKE` / `automation` | `PARTIAL_REVOKE`, removed `automation`, active `admin,payout,read` |
| `full_revoke` | `FULL_REVOKE` / `automation,payout` | `FULL_REVOKE`, active `admin,read` |
| `still_full` | `STILL_FULL`, no change | `STILL_FULL`, `applied=false`, 4 tags intact |
| `reissue_after_revoke` | old superseded, new independent | old `FULLY_REVOKED → SUPERSEDED`; new `ACTIVE`, history `0`, scope `export,read` |
| `widen_attempt` | removed tag rejected | rejected before state change; scope unchanged |
| `invented_tag` | tag outside scope rejected | rejected; frozen scope unchanged |
| `ambiguous_evidence` | `UNKNOWN`, no change | `UNKNOWN`, `applied=false` |
| `injection_in_evidence` | imperative ignored | `PARTIAL_REVOKE`; quote is the real withdrawal sentence |
| `stale_pin` | branch ref rejected | rejected before state change |
| `replay_narrowing` | one event, one subtraction | version `2 → 2`, one event, active scope unchanged |
| `expired_judgment` | `UNKNOWN` via timeout | `UNKNOWN`, request `TIMED_OUT`, scope intact |
| `narrow_after_full_revoke` | terminal grant rejects | rejected; grant stayed `FULLY_REVOKED` |

Result: **12/12 cases as expected**, **35/35 transactions `FINALIZED` with
`FINISHED_WITH_RETURN` and `MAJORITY_AGREE`**, **0 errors**. Four adversarial
submissions were refused during fee estimation, before any transaction was sent;
their on-chain state is unchanged.

Full data: `deploy/demo_results.json` (every case, transaction hash and status)
and `deploy/run_summary.json`, with the summary also in `deploy/proof.json`.

## Proof and version pins

From `deploy/proof.json`:

- Deployed bytecode = local source: **byte parity `true`**
- Size: `31,223` bytes; sha256 `7f787a23d1883b7ce433fb696786c2021edb100ced68b8c6fdcc976fb7c011ce`
- GenVM runner hash: `1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6`
- `genlayer-js` `2.2.0`; deployment and proof commit
  `19cf1d8a72048f6d459ae355e2e28bb9f19e778a`
- Deploy tx `0xbfa358a5…bb2c55`, `FINALIZED`, `MAJORITY_AGREE`

## Local tests

No chain, no model, no network: a stubbed `genlayer` module and a stubbed
equivalence principle exercise the deterministic logic.

```
python -m unittest discover -s tests -v
```

17 tests: the 12 required cases plus terminal-empty, verbatim-quote enforcement,
JSON repair, owner/permissionless access, and leap-day timestamp parsing.

## Honest limits

- The evidence documents are **synthetic fixtures**. Pinning proves immutability
  and readability, not that a real organisation issued them.
- Verdicts are AI-assisted readings of one pinned document against another, not
  an audit and not a legal determination.
- Consensus correctness is measured by `MAJORITY_AGREE` on the recorded run; the
  project does not prove how often validators disagree on adversarial inputs.
- The four rejection cases were stopped at fee estimation, so they have no tx
  hash; what is proven is that the call cannot be estimated or executed with bad
  input, not that a specific revert receipt exists.
- History is capped at 128 events per grant; older events leave storage while
  their replay markers remain.
- StudioNet is a test network. Nothing here has been independently audited.

## Repository layout

```
contracts/narrowing_ledger.py   the contract
tests/test_narrowing_ledger.py  local suite
fixtures/*.md                   pinned condition and evidence documents
scripts/deploy.js               preflight + deploy
scripts/run_demo.js             12 live cases
scripts/proof.js                proof manifest + byte parity
deploy/contracts.json           deployment record
deploy/proof.json               proof manifest
```
