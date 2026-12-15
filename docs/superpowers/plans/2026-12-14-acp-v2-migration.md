# ACP v2 migration plan

> **For agentic workers:** this plan is phased. Phase 0 ships alone and changes no behavior. Later phases each need their own PR and the user's go-ahead. Use `executing-plans` after the user approves a phase.

**Goal:** Move Zorvo's ACP client from one v1 implementation to a negotiated v1/v2 dual stack, so an agent that supports v2 (Claude Code today) uses it, while Qwen Code and older agents stay on v1.

**Architecture:** one connection speaks exactly one negotiated version. A thin protocol layer per version sits behind the existing `AcpManager` connection, pool and routing code. Phase 1 adds the v2 setup path with the preview switch off; Phase 2 adds the prompt lifecycle and enables it; Phase 3 adopts the native v2 message model.

**Spec:** [ACP v2 migration guide](https://agentclientprotocol.com/protocol/v2/migration.md), [Overview](https://agentclientprotocol.com/protocol/v2/overview.md), [Initialization](https://agentclientprotocol.com/protocol/v2/initialization.md).

**Tech stack:** Rust (hand-written JSON-RPC ACP client, Tauri), TypeScript/React webview, Vitest, Cargo tests, a fake ACP agent fixture.

## Protocol matrix

Zorvo asked `protocolVersion: 1` when this plan was written. Phase 6 makes every fresh launch ask for ACP v2 by default (`src-tauri/src/acp/manager/handshake.rs::initialize`, `PROTOCOL_VERSION` in `src-tauri/src/acp/manager.rs`) and keeps a one-step, per-agent fallback to v1, cached in memory by `(profile id, profile.version)` for the app run (system-provided agents whose binary changes separately from `profile.version` get one run's cache entry and the one-step retry self-corrects).

Probed locally against the installed adapters with `protocolVersion: 2` (Claude Code, Qwen Code on 2026-12-14; Antigravity and OpenCode on 2026-12-15; Codex `codex-acp` via `npx` on 2026-12-16):

| Agent | Version | Asked | Selected | Notes |
| - | - | - | - | - |
| Claude Code | `claude-agent-acp` 0.117.1 | 2 | **2** | `capabilities.session` has `delete`, `fork`, `title`, `status`, `options`, `systemPrompt`, `additionalDirectories`; `session/new` returns `sessionId`, `configOptions`, `availableCommands` (37), no `modes`/`models` |
| Qwen Code | `qwen-code` 0.30.0 | 2 | **1** | v1 `loadSession`, `promptCapabilities`, `sessionCapabilities`, `mcpCapabilities`; reconnects with v1 and is cached for the run |
| Antigravity | `agy` CLI 1.5.23 (registry 1.5.2) | 2 | **1** | v1 `loadSession`, `sessionCapabilities` (`resume`, `close`, `load`, `list`, `additionalDirectories`, `fork`), auth `oauth-personal`/`oauth-business`/`gemini-api-key`/`agent-platform`; reconnects with v1 and is cached for the run |
| OpenCode | `opencode` 2.5.1 | 2 | **1** | v1 `loadSession`, `mcpCapabilities.http`, `sessionCapabilities` (`additionalDirectories`, `close`, `delete`, `fork`, `list`, `resume`), `_meta` `opencode/child-session-updates: true`, auth `opencode-login`; reconnects with v1 and is cached for the run |
| Codex | `codex-acp` 2.12.1 (`npx`) | 2 | **2** | v2 `capabilities`: `auth.status` (`_meta.authStatus`), `providers`, `session` (`prompt.embeddedContext`, `prompt.image`, `mcp.stdio`/`http`/`acp`, `delete`, `additionalDirectories`, `fork`, `options`, `title`, `systemPrompt`); `session/new` in an isolated HOME returns `Authentication required`; system `codex` CLI 0.172.0 has no `acp` subcommand |

Claude v2 config options already use `configId`, `type` and `category`: `model`, `effort`, `fast` (`boolean`, `speed`), `ultracode` (`boolean`, `model_config`), `mode`. Zorvo's composer only renders `select` options today, so `fast` and `ultracode` would be invisible until Task 1.3.

The adapter's v2 path reads `_meta.claudeCode.options.settings` too (`dist/v2/setup.js`), so the Workflows switch added in PR #415 keeps working under v2.

Current v1-only points that v2 changes:

- `session/prompt` ends the turn through its `stopReason` (`AcpManager::prompt`); v2 acknowledges insertion and ends the turn through an idle `state_update`.
- `src/lib/acp-events.ts` folds v1 update variants (`agent_message_chunk`, `tool_call`, `plan`, ...).
- Reopen chooses `session/load` or `session/resume` (`src-tauri/src/acp/manager/reopen.rs`); v2 has no `session/load`.
- Auth calls `authenticate` and reads `authMethods[].id` / terminal `env` as an object.
- `set_config_option` already sends `configId`, but v2 also requires a `type` discriminator and a boolean value for boolean options. The Tauri command takes a string today.
- Modes and models use `session/set_mode`, `session/set_model` and config option `id`; v2 exposes them as config options only.
- MCP servers have no `type: "stdio"` discriminator.
- The fake agent (`src-tauri/tests/fixtures/fake_acp_agent.mjs`) answers v1 only.
- Client file-system and terminal methods are already declined (`fs.readTextFile: false`, `writeTextFile: false`, `terminal: false`), so their removal in v2 is a no-op for Zorvo. Agent-owned display terminals are new and optional.
- `additionalDirectories` is not used by Zorvo today.

## Constraints

- **v1 stays.** Qwen 0.30.0 is v1 and is a default agent. No phase may break a v1 session.
- **Preview opt-in (superseded by Phase 6).** ACP v2 is Preview; the guide recommended an opt-in while feedback came in. Phase 6 makes v2 the default with automatic v1 fallback and removes the switch.
- **One version per connection.** Never mix shapes on one connection after `initialize`.
- **Untrusted input.** Agent updates stay parsed, never rendered as HTML, never executed.
- **No silent override of agent settings.** The existing Workflows switch is the only per-session override.
- **Sessions are durable.** v2 message IDs and upserts cannot corrupt saved v1 transcripts or the reverse.

## Approach options

1. **v2 to v1 compatibility adapter only.** Fast; current UI unchanged. Loses message IDs, upserts, background work, structured diffs. Good as a bridge, not as the destination.
2. **Native v2 model with a v1 to v2 adapter.** Clean long term, but rewrites the reducer, persistence and plans before any v2 agent is used. High risk.
3. **Hybrid, phased (recommended).** Phase 0 negotiation; Phase 1 v2 setup and attach behind a switch that stays off; Phase 2 prompt lifecycle and enable; Phase 3 native model; Phase 4 lifecycle extras; Phase 5 v2 extras. Each phase ships independently.

## Target shape

```
AcpManager (connection, pool, routing, events)
  └─ Negotiated { version, capabilities, authMethods }   per connection
       ├─ v1 layer: the existing builders (initialize, session/load, authenticate, set_mode, ...)
       └─ v2 layer: new builders (initialize, session/resume, auth/login, config options, ...)
            └─ update normalizer: v2 session/update -> internal events (Phase 2)
```

- `src-tauri/src/acp/protocol.rs` (new): `AcpVersion`, `Negotiated`, `AgentCapabilities`, `AuthMethod`, `SessionSetup`.
- `src-tauri/src/acp/v2/` (new): initialize, session, auth, config, updates.
- The v1 code stays where it is; a small dispatch in `handshake.rs` / `manager.rs` chooses the layer. No bulk file move.
- Phase 2 keeps the webview contract; Phase 3 adds `protocol` and message IDs to the session info.

## Phase 0: negotiate and record (no behavior change)

Ships alone. The preview switch stays off, so every connection still speaks v1.

- [ ] **Task 0.1: version and capability types.** Add `AcpVersion`, `Negotiated`, `AgentCapabilities` in `src-tauri/src/acp/protocol.rs`; parse both `agentCapabilities` (v1) and `capabilities` (v2) into one struct. A v1 `loadSession`/`sessionCapabilities` marker maps to the v2 `session` baseline; a v2 `capabilities.session` means list/resume/close/prompt/cancel are present. Tests: a v1 fixture and a v2 fixture from the real Claude probe.
- [ ] **Task 0.2: negotiated initialize.** `handshake.rs::initialize` takes a requested `AcpVersion`. A v2 request uses `protocolVersion: 2`, `info` (name, version), and `capabilities` with `auth.terminal: {}` and the v2 `elicitation` object; a v1 request keeps today's shape. Parse the selected version from the response. Store it on the connection entry next to `agent_capabilities`. Every initialize call site (session start, `probe.rs`, `sign_in.rs`) uses the same negotiation, so a draft sees the same options as the session.
- [ ] **Task 0.3: fallback.** When a v2 request is answered with `protocolVersion: 1`, close the connection and reconnect with a v1 initialize, so v1 terminal auth and client capabilities are not lost. Cache `(profile id, installed version) -> AcpVersion` in `AcpManager`; a v1-only agent pays the extra spawn once per app run. If the response is `-32022`, use its `supported` list the same way. If a v1 request gets `-32022` with only `[2]` supported while the preview switch is off, fail with a plain message that ACP v2 must be turned on for this agent.
- [ ] **Task 0.4: dual fake agent.** `fake_acp_agent.mjs` reads `FAKE_ACP_PROTOCOL` (`1`, `2`, `reject`) and answers with the matching shape, logging the requested version and shape. Tests: v2 request to a v2 fake uses one spawn; v2 request to a v1 fake reconnects once and speaks v1; reject lists fall back or fail as documented.
- [ ] **Task 0.5: envelope checks.** Assert Zorvo never sends a `null` request id or a JSON array (ACP has no batches), and that an incoming array is rejected. Tests at the connection layer.
- [ ] **Task 0.6: probe the rest.** Run the version probe against the installed Codex, Antigravity and OpenCode adapters; record the matrix in this file and in `CLAUDE.md`. Antigravity (`agy` 1.5.23) and OpenCode (`2.5.1`) probed on 2026-12-15 and both selected v1 on a v2 request; Codex (`codex-acp` 2.12.1 via `npx`) probed on 2026-12-16 and selected v2 on a v2 request.

Exit: no user-visible change; `cargo test` green; the matrix is complete.

### Phase 0, first PR in steps

1. Write a failing test that parses a v1 `initialize` answer and a v2 one into the same `Negotiated` value.
2. Implement `protocol.rs` and make the test pass.
3. Write a failing test with the fake agent set to v2: one spawn, `protocolVersion: 2`, v2 request shape.
4. Implement the v2 request and selected-version parsing.
5. Write a failing test with the fake agent set to v1: one v2 request, one reconnect with v1, terminal auth capability present.
6. Implement the reconnect and the per-agent version cache; run the full Rust suite.
7. Commit: `feat: negotiate ACP v1 and v2 per connection`.

## Phase 1: v2 setup and attach (switch stays off)

No prompt yet. A v2 connection can open, be configured, sign in, list and resume, but the preview switch is not offered in the UI until Phase 2.

- [ ] **Task 1.1: preview setting.** `Settings.acpV2` (strict off, camelCase `acpV2`), a row under Settings → Agents: "ACP v2 (preview)" with "Uses the agent's v2 protocol when it offers one. Off leaves every agent on v1. Applies to sessions you start or reopen from then on." Wire it into the launch path. The row stays hidden or disabled until Phase 2, depending on the phase split the user picks.
- [ ] **Task 1.2: v2 session setup.** `session/new` sends `cwd`, optional `mcpServers`, `_meta`; read `configOptions` with `configId` (normalize to `id` for the webview), `availableCommands`, and no `models`/`modes`. `session/resume` sends the full `mcpServers` list and `additionalDirectories` (empty today); `replayFrom: {type: "start"}` for the v1 `load` behavior, none for reattach. Read `replay_complete`. `session/list` parses the v2 `SessionInfo` shape. The draft probe and sign-in probe use the same v2 shapes.
- [ ] **Task 1.3: config options.** Normalize v2 `configId` to the webview's `id`; read `type` (`select` | `boolean`), `category`, `groupId`. `session/set_config_option` sends `configId`, `value`, and `type: "id"` or `type: "boolean"`; the Tauri command accepts a JSON value, not only a string. Extend `AcpConfigOption` and `composer-controls.ts` for boolean options and render `fast` and `ultracode` as On/Off chips. A `config_option_update` replaces the full list. Tests: v2 Claude's five options render and toggle.
- [ ] **Task 1.4: v2 auth.** `auth/login` in place of `authenticate`, `auth/logout`, `auth/status` and `auth/status_update`; read `methodId`, required `type`, and terminal `env` as `{name, value}` entries. Keep the v1 parser for v1 connections. Tests: method parsing and a terminal login launch.
- [ ] **Task 1.5: permissions.** Read v2 `title`/`description` and `subject`; apply a `tool_call` subject like a `tool_call_update`, render a generic card for unknown subjects, keep the v1 shape for v1. The option list needs at least one entry. Answer `cancelled` when the user dismisses a card that the agent cancels with `$/cancel_request`. Tests: tool-call subject, command subject, absent subject.
- [ ] **Task 1.6: MCP discriminator.** Add `type: "stdio"` to Zorvo's `mcpServers`, check `session.mcp.stdio` before sending, and keep names unique when Zorvo's own server and the session's servers are combined. Absolute `command` is already the case.
- [ ] **Task 1.7: setup tests.** Fake v2 and real Claude: open, read options, set a boolean and a select, resume with and without replay, list. No prompt.

Exit: a v2 connection opens, configures, signs in and resumes in tests; the preview switch is still off, so users see no change.

## Phase 2: v2 prompt lifecycle and updates (preview on)

- [ ] **Task 2.1: prompt acknowledgement.** `session/prompt` returns `messageId`; emit a new ack event instead of `TurnEnded`. Add `idempotencyKey` per send and reuse it on retry.
- [ ] **Task 2.2: state updates.** Track `running`, `requires_action`, `idle`, `unknown` per session. `idle` ends the turn with its `stopReason`, or fails with `error`. `requires_action` drives the waiting state. Cancellation ends with idle `cancelled`. `refusal` only reports a refusal, never removes the user's message. A prompt not inserted before `session/cancel` gets `-32800`.
- [ ] **Task 2.3: update normalizer.** Fold v2 `session/update` into the current contract: `user_message`/`agent_message`/`agent_thought` and their chunks into the open reply by `messageId`; first `tool_call_update` creates a tool call, later ones patch, `tool_call_content_chunk` appends, `cancelled`/`paused` statuses map; `plan_update` items into the current plan, `plan_removed` clears; `config_option_update` replaces the options; `replay_complete` ends a replay; unknown variants are ignored. Tests for each mapping.
- [ ] **Task 2.4: cancellation.** `session/cancel` keeps accepting updates; dismiss only requests the agent cancels with `$/cancel_request`; do not answer every pending permission request. Tests: cancel mid-turn, cancel while waiting on permission, cancel before insertion.
- [ ] **Task 2.5: frontend and smoke.** `useAcpSessions` ends the turn from idle, keeps busy while `running`, and does not end on the prompt response. Enable the preview switch. With it on, open a Claude v2 session, check the composer (model, effort, mode, fast, ultracode), send a prompt, stop a turn, approve a permission, sign in, reopen the session, and open the Workflows switch. Record the result in the PR. Do not run this in CI.

Exit: Claude works end to end on v2 with the switch on; v1 and Qwen are unchanged.

## Phase 3: native v2 message model

- [x] **Task 3.1: message IDs.** Add `acpMessageId` to `ChatMessage`; key agent, user and thought messages by `(type, id)`; reconcile the optimistic user message with the `user_message` update and prompt response.
- [x] **Task 3.2: upserts.** Whole-message updates replace or clear content; chunks append; `_meta` patches by key; tool calls create on first `tool_call_update` and patch; `plan_update`/`plan_removed` by `planId`; `usage_update` patch fields; `session_info_update` `_meta` patches.
- [x] **Task 3.3: replay.** `replay_complete` ends a resume replay; a replay that ends without it is truncated. Persistence round-trips the new IDs.
- [x] **Task 3.4: reducer tests.** Golden fixtures for live, replay, replacement, clearing, interleaved chunks, `_meta` patches and unknown variants.

Exit: v2 sessions use the native model; the Phase 2 adapter is deleted for v2.

## Phase 4: lifecycle extras

Resume already ships in Phase 1, because v2 has no `session/load` and a v2 session must be able to reopen.

- [x] **Task 4.1: close, delete, title.** Add `session/close` on stop for v2; use `session/delete` and `session/set_title` when advertised; map v2 `session_info_update`. `session/delete` treats `-32002` as success; session-scoped requests for a gone session surface as "session ended", not a generic failure.
- [x] **Task 4.2: fork.** Gate `session/fork` on `capabilities.session.fork`; keep the v1 path. Tests for the capability gate.
- [x] **Task 4.3: session list.** v2 `session/list` fields and cursors; import path uses the negotiated shape.

Exit: reopen, import, delete, title and fork work on both versions.

## Phase 5: v2 extras

- [x] **Task 5.1: subagents.** Handle `subagent_update` and `session_message` without a capability; attribute child `sessionId` updates; discard child state on parent resume.
- [x] **Task 5.2: background work.** Read `state_update.background`; render `paused` tool calls; offer cancel only while `capabilities.cancel`.
- [x] **Task 5.3: diffs.** Render `patch.text` (`git_patch`) and build file rows from `changes`; handle patch-less diffs.
- [x] **Task 5.4: terminal display.** Agent-owned `terminal_update`/`terminal_output_chunk`; no input. Optional if no agent sends it.
- [x] **Task 5.5: elicitation.** Stop evaluating `pattern`; unknown actions cancel; session-scoped elicitation reports `requires_action`.
- [x] **Task 5.6: notices and compaction.** v2 sends them without a capability; Zorvo already folds `notice`, `compaction_update` and `compaction_summary_chunk`, so add a regression test rather than new UI.

Exit: v2 features that the current UI can express work; everything else is ignored safely.

## Phase 6: make v2 the default

- [x] Remove the preview switch, request v2 by default, keep the v1 fallback and the per-agent cache.
- [x] Keep v1 forever for Qwen and older agents until their adapters ship v2.
- [x] Update `CLAUDE.md`, the Settings design note, and the protocol matrix.

Exit: every fresh launch asks for ACP v2 unless cached as v1; Qwen Code and older v1 agents reconnect once with v1 and are cached for the app run by `(profile id, profile.version)`; Settings has no ACP protocol switch.

## Risks and open decisions

- **Turn end is the sharp edge.** v2 moves stop reasons to `state_update`; a mistake leaves the composer busy or ends a turn early. This was the gate for Phase 2.
- **Resume must be in Phase 1.** Without it, a v2 session cannot reopen. It is not "extras".
- **v1 fallback cost.** A v2 probe against a v1-only agent costs one extra spawn. The per-agent cache makes it once per run, keyed by `(profile id, profile.version)`. Do not cache across launches in `state.json`: the installed version can change. For system-provided agents whose binary moves separately from `profile.version`, the entry lasts one run and the one-step retry self-corrects.
- **Global vs per-agent switch (settled in Phase 6).** The preview switch was removed: every fresh launch asks for v2 and falls back per agent; there is no per-agent switch.
- **v2 message model vs the saved transcript.** Phase 3 must keep old transcripts readable; add IDs as optional fields.
- **Boolean options.** Claude v2 makes `fast` and `ultracode` booleans; without Task 1.3 they disappear from the composer. The boolean composer handling stays in Phase 6.
- **Preview status (superseded by Phase 6).** The migration guide calls v2 Preview; Phase 6 made it the default with v1 fallback and no switch.
- **Plan size.** Phase 1 and Phase 2 are each large PRs. Split by task if review gets heavy.

## Test plan

- Rust unit: version parsing, capability normalization, v1/v2 request builders, v2 update normalizer, fallback and `-32022`, null ids and batches.
- Integration: dual fake agent for open, prompt, cancel, resume, list, auth and permissions; the v1 regression suite stays green.
- Frontend: boolean config options, turn end from `state_update`, message upserts, plan replacement, replay complete, unknown variants.
- Real adapters (local, not CI): Claude 0.117.1 v2 (already negotiates 2) and Qwen 0.30.0 v1 fallback.
- Every phase: `pnpm lint`, the touched Vitest files, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`.

## Open questions for the user

1. Start with Phase 0 only, or Phase 0 + Phase 1 in one branch? Recommendation: Phase 0 alone, then review it before Phase 1.
2. Global preview switch (recommended) or per-agent?
3. Should Phase 2 keep the v2 to v1 adapter, or go straight to the native model (slower, riskier)? Recommendation: keep the adapter for Phase 2, replace it in Phase 3.
