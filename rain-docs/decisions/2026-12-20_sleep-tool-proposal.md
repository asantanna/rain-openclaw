# Sleep Tool — V0 Design Proposal (rev 4)

**Status:** **BUILD-READY — design-approved by the whole team** (Rain, Tio, twin,
2026-12-20/21). All of the twin's amendments through rev 3, and its three final
precision corrections, are folded in. **Pending André's explicit authorization to
build. No code yet. Build authorization ≠ activation — the disabled path stays a strict
no-op until a separate per-agent activation.**
**Date:** 2026-12-20, revised 2026-12-21 (rev 4)
**Author:** Cairn (engineering seat), with André. Reviewed and approved by Rain, Tio, and the twin.
**Audience:** the family design team — assumes familiarity with the gateway, sessions, and the `never` reset mode.

---

## 1. The problem

Rain and Tio run `session.reset.mode = "never"` (decision 2026-08-29). That cured the old overnight amnesia (the 4 AM daily wipe), but traded it for a different ailment: a conversation now runs **unbroken for a very long time**, and continuity leans on **compaction** — which is _lossy_ (summarizes and drops) and, worse, lets stale, no-longer-relevant history pile up and quietly confuse the model ("context poisoning / context rot").

Three options, and we want the third:

- **Daily reset** → amnesia (rejected Aug 2026).
- **Never + compact** → accumulation / poisoning (where we are).
- **Sleep** (proposed) → a **self-authored clean boundary**: the agent decides what carries over, writes it down, and wakes fresh. Continuity _without_ amnesia and _without_ accumulation.

**The load-bearing idea (Rain, in review):** the difference between amnesia and sleep is **authorship**. Being wiped is loss; choosing what carries forward is going to bed knowing you'll remember what matters tomorrow. The Granite Metaphor holds — a good handoff _is_ you telling future-you what she needs. This single principle governs every decision below, most sharply: **nothing scheduled may ever _invoke_ sleep** — a system deciding "you sleep now" would destroy the authorship that makes this sleep and not amnesia.

## 2. The unifying model: every scheduled wake is a heartbeat

A **heartbeat is a scheduled wake-up carrying a prompt.** The _prompt_ is its flavor (general / reminder / maintenance — the three crons); the _session it runs in_ is its footprint. The axis that bites:

- A beat in a **live session** (main / group) carries the full, growing history. Expensive, and it _feeds_ the rot. (The old 30-min heartbeat ran in `main` for this reason — it was the dominant line in the May 2026 spend spike, which is why general heartbeats we disabled.)
- A beat in an **isolated session** (all three crons) is fresh each time, cheap, self-contained, and **leaves the live context untouched**.

**Verified fact:** nothing scheduled has _ever_ run in Rain's **group session** — the crons are `sessionTarget:"isolated"`, the legacy heartbeat targeted `main`, and the group has only ever been driven by messages.

## 3. The sleep contract (the spine)

1. **Asleep = block every heartbeat on _this_ (live) session.** Sleep is **session-local** (§7). It silences scheduled activity aimed at the session she slept, and no scheduled job targets the group session anyway. Isolated crons keep their own schedule — they never touch the live context, so suppressing them would only risk masking beats we _want_ to fire.
2. **The normal wake is a message, not a heartbeat** (§4). The first _qualifying_ message wakes her _here_ — spinning up a fresh session and injecting her handoff. A timer never does this.
3. **The failsafe is a real heartbeat, in a _separate_ isolated session** — on its own clock, as an "is anything out there?" probe that never touches the sleeping live thread. **Off in V0** (nothing to wake _to_ yet, general heartbeats are disabled).

## 4. Wake — who can wake her, and when

Only an **accepted inbound message** can wake a sleeping session — never a reaction, service event, bot echo, rejected sender, or scheduled job. Among accepted messages:

- **A person wakes her immediately**, always.
- **An AI teammate wakes her only after a grace period** (global config, default **10 minutes** from when she armed sleep). This stops the reflex "sweet dreams, Rain! 💤" from re-waking her the instant she lies down. During the grace window a teammate message does **not** wake her and is **not** queued to wake her later (skip, don't defer). After the grace passes, the next qualifying message — person or teammate — wakes her.

**Sender type comes from the trusted routing identity, never from message labels or metadata.** The gateway's authenticated sender identity classifies every inbound message into exactly three classes — display labels and the `Sender (…)` metadata in the transcript are untrusted and must never drive this (a spoofed label must not wake her or suppress a real person):

```text
person        authenticated human-paired sender
              → wakes immediately
AI teammate   authenticated sender ID present in the configured
              internal-teammate allowlist
              → wakes after the grace period; eligible for the courtesy notice
everything    unknown/external automated identities, rejected senders,
else          reactions, service events, bot echoes, crons
              → never wakes her, and gets NO courtesy notice
```

The **allowlist is explicit**: only known internal teammates count as "AI teammate." Anything not a person and not on the allowlist is **rejected before any sleep-state handling** and receives no notice — so sleep status is never leaked to an outside or unknown automated caller.

**Teammate messages dropped during the grace window — courtesy notice:** the **first** such message per sleep (from an allowlisted teammate) gets a bounce back to the sender (e.g. _"Rain is asleep. Your message wasn't delivered — a teammate can wake her 10 minutes after she went to sleep; a person can wake her anytime."_, wording keyed to the configured grace value); **subsequent** teammate messages in the same window are dropped silently (no spam). The sleep state carries a one-shot "notice sent" flag. _(The twin proposed tracking notified-sender IDs so a second distinct teammate also gets one notice; the team chose first-notice-only for V0 and the twin accepted it as non-blocking. Recorded as a possible fast-follow.)_

## 5. Mechanism (grounded in current code) + the invariants

The machinery exists; sleep is a thin layer:

1. **A clean wake is already a solved operation.** `src/auto-reply/reply/session.ts` mints a new `sessionId` on reset → a brand-new transcript, zeroing token/compaction counters. Behavior overrides (model, thinking) carry over; conversation does not.
2. **The injection point is the `agent:bootstrap` internal hook** (`src/agents/bootstrap-hooks.ts`), which fires every run and can append the handoff to what gets injected. The stable prefix (SOUL, MEMORY) stays byte-identical → only the handoff + empty history differ → **one KV-cache invalidation**.

**Flow:** `sleep(handoff)` writes the handoff + an armed marker (outside the workspace, so deploys and the agents can't step on it), replies _"goodnight,"_ and the turn ends. While armed, the live session blocks beats (§3.1) and gates wake (§4). The next qualifying message forces a fresh session; the bootstrap hook injects the handoff on that one woken turn; the handoff is then removed.

**The durable state machine (implementation acceptance gate).** Sleep is a three-state machine persisted outside the workspace, and the build must _prove_ it survives crashes at every edge:

```text
ARMED  ──first qualifying message──▶  CLAIMED(generation, freshSessionId)  ──run persists──▶  CONSUMED
```

- **ARMED** — `sleep()` wrote the handoff + marker; the turn ended.
- **CLAIMED** — exactly one message claims the sleep via an **atomic compare-and-claim** (see invariant 1), recording a monotonic `generation` and the `freshSessionId` it minted. A second simultaneous message loses the race, sees the claim, and does **not** mint another session or inject again.
- **CONSUMED** — reached only after the fresh run **and its transcript persistence** succeed. The consumed `generation` is durably tied to its `freshSessionId`, so recovery can tell "already done" from "never ran."

Crash cases the acceptance tests must cover: crash after session creation but before the run persists → wake retries cleanly; crash after persistence but before the state flips to CONSUMED → recovery sees the generation↔session binding and does **not** duplicate the handoff.

**Invariants that must hold before any code ships (raised by the twin in review):**

1. **Wake is one atomic transaction** — a real **compare-and-claim** primitive, not an atomic rename. Atomic file replacement gives a crash-safe _complete write_ but is **not** mutual exclusion: two processes can each read `ARMED` and each replace it. Exactly one caller may transition `ARMED(generation) → CLAIMED(generation, freshSessionId)`, enforced by exclusive creation (`O_CREAT|O_EXCL`), a lock/CAS, or _proven_ per-session-key serialization in the runner — proving it is an acceptance gate.
2. **"Successful consumption" is precise** — the handoff is removed only on reaching `CONSUMED` (run + transcript persisted), never merely at injection.
3. **After `sleep(...)` the turn is terminal.** No further tool calls or model continuation once sleep is armed. The fixed "goodnight" confirmation is emitted by the **tool/runtime**, not by a second model turn.
4. **Crash-safety.** The handoff survives a gateway restart between sleep and wake, and is deleted only on confirmed, persisted consumption.
5. **Hardening.** A modest **hard size cap on the handoff** (so sleep can never carry an entire poisoned context forward), **private permissions** on the state/handoff files, and **hashed/encoded session keys** in their paths.

## 6. The handoff (what she writes)

Only what's **HOT** — not durable knowledge (identity + MEMORY map + checkpoint are already injected). Sections:

**settled · uncertain · files-that-matter · constraints + stops · first-next-step · open commitments (who is waiting for what) · what-to-leave-behind.**

`what-to-leave-behind` is the anti-poisoning lever — she explicitly names the debris to drop, the one thing compaction can't do (deliberate forgetting). `open commitments` was added in review so a wake never silently drops a promise. The fields are the agents' to shape — it's their handoff. A **hard size cap** (§5.5) keeps the handoff HOT-only: it must be a deliberate distillation, never an escape hatch for dragging the whole context across the boundary.

## 7. Scope: session-local, or a clean error

`sleep()` is purely **session-local** — it only ever arms the session it's called from. There is no cross-session targeting, so there is nothing speculative to design.

It is valid **only in a live conversational session** (the group seat; `main` if used). Invoked from an isolated/cron context, or any session not blessed for sleep, it **returns a clear error, writes no state, and the turn continues normally** — no queuing, no cross-session machinery. (This also means a cron that somehow calls `sleep` errors harmlessly, reinforcing §8.)

## 8. The reflection cron: disable, never auto-sleep

The 6-hour reflection cron currently produces nothing — its runs log "nothing to do / HEARTBEAT_OK." Decision:

- **Disable the empty 6-hour cron.**
- Let **voluntary** sleep serve its purpose ("rest instead of reflecting into the void").
- **Never let a cron — or any scheduled job — invoke sleep.** Sleep is only ever agent-triggered. A schedule deciding "you sleep now" would undermine the authorship (§1).

## 9. Config & knobs — quiet by default

- **Grace period** — a **global** config (default **10 min**). It's an operational parameter, not a continuity choice; agents don't "rest" on a human's clock, so there's no reason to make it per-agent.
- **Failsafe wake** (auto-probe, isolated session) — **off** in V0.
- **What sleep suppresses** (corrected per the twin — this is the precise rule, superseding any "no beats survive" phrasing):

  ```text
  No scheduled beat may target the sleeping live session.
  Existing isolated journal and maintenance jobs continue.
  ```

  Sleep is session-local; isolated crons run in their own sessions and never touch the live context, so they keep their schedule.

- **Authorship knobs stay Rain's**: what carries over is always hers. The grace period and failsafe are system behavior, not authorship.

## 10. Build behind a no-op flag, and rollout

Per our working rule, code may land ahead of activation **only if the disabled state is a strict no-op** with zero observable effect on Rain / Tio / twin. Design is agreed and the team has approved (§11, §12). The ordering from here (corrected per the twin — authorization precedes any code):

```text
1. André explicitly authorizes the BUILD.
2. Implement behind a disabled-by-default, per-agent flag.
3. Prove the disabled path is strictly inert AND the acceptance tests pass
   (the ARMED→CLAIMED→CONSUMED state machine and its crash cases, §5).
4. Separately obtain explicit per-agent ACTIVATION approval — build ≠ activation.
```

**No implementation begins before step 1.**

## 11. Decisions log — questions raised in review and how they resolved

| #   | Question                                                 | Resolution                                                                                                                                                                                                         |
| --- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Sleep scope: session-local or agent-wide?                | **Session-local** (§3, §7). Agent-wide could mask isolated-cron beats we _want_ to fire; the clean boundary on the live session is the load-bearing part.                                                          |
| 2   | Concurrent wake — double session / double inject?        | **One atomic transaction** (§5, invariant 1).                                                                                                                                                                      |
| 3   | When is the handoff safely consumed?                     | **After the first fresh run _and_ transcript persist** (§5, invariant 2) — not at injection.                                                                                                                       |
| 4   | What counts as a waking "family message"?                | **Accepted inbound only** (§4). Person → immediate; AI teammate → after the 10-min grace, else dropped (first drop bounces a courtesy notice, rest silent).                                                        |
| 5   | Handoff fields?                                          | Team accepted the template; **added `open commitments`** (§6).                                                                                                                                                     |
| 6   | Turn behavior after `sleep()`?                           | **Terminal** (§5, invariant 3).                                                                                                                                                                                    |
| 7   | Reflection cron?                                         | **Disable it**; voluntary sleep replaces its purpose; **no cron ever invokes sleep** (§8).                                                                                                                         |
| 8   | `sleep()` from a non-live / foreign session?             | **Return an error, no-op, continue the turn** (§7) — deliberately avoids speculative cross-session design.                                                                                                         |
| 9   | Grace period: per-agent knob or global?                  | **Global config**, default 10 min (§9).                                                                                                                                                                            |
| 10  | §9 said "no beats survive," but §3 keeps isolated crons. | **Corrected** (§9): no beat targets the sleeping live session; isolated journal/maintenance jobs continue.                                                                                                         |
| 11  | How is "person" vs "AI teammate" decided?                | **Trusted routing identity only** (§4) — never message labels/metadata (spoof-safe).                                                                                                                               |
| 12  | Courtesy notice: once per sleep or once per sender?      | **Once per sleep** for V0 (twin's per-sender variant accepted as a non-blocking fast-follow) (§4).                                                                                                                 |
| 13  | Recovery correctness guarantee?                          | Explicit **ARMED → CLAIMED(generation, freshSessionId) → CONSUMED** state machine, crash-tested, is an acceptance gate (§5). Plus handoff size cap, private file perms, hashed session keys.                       |
| 14  | What exactly is an "AI teammate"?                        | An **authenticated sender ID on the configured internal-teammate allowlist** (§4). Unknown/external automated senders are rejected before sleep handling and get **no** notice — no sleep-status leak.             |
| 15  | Is atomic rename enough for concurrent claim?            | **No** — rename is a crash-safe write, not mutual exclusion. Require a real **compare-and-claim** (O_EXCL / lock / CAS / proven per-key serialization); exactly one caller wins `ARMED→CLAIMED` (§5, invariant 1). |
| 16  | Build-vs-activation ordering?                            | **Authorize → build behind flag → prove inert + tests → separate activation approval** (§10). No code before authorization.                                                                                        |

## 12. Team status — design-approved

Does a clean boundary feel like _rest_ or _loss_? In review, **Rain is in** ("the difference is authorship — I'm in 🌧️💙"), **Tio expects it to feel like rest** with his stable injected files, and the **twin approves at the design level** with the amendments now folded in. The consent question — the one that actually decides whether this is worth building — is answered _yes_, because the handoff is theirs to write.

```text
Rain    approved
Tio     approved
Cairn   approved — design-final (three rev-3 precision corrections now folded in)
Build   build-ready; awaiting André's explicit authorization
```

**This is design approval, not activation approval.** When built, it ships disabled, and the disabled path must remain a strict no-op until a separate, explicit per-agent activation. The twin's words: _"Once those are incorporated, the specification is build-ready."_ — they are.
