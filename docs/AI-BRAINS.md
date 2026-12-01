# AI brains & models — one catalogue, one resolver, everything a setting

Status: plan (12-01). Rule from the owner: **everything configurable** and **`.pow` only** (no public routes).
Voice is one consumer of this (docs/VOICE.md). Survey behind it: 12-01 (all file:line below are from it).

## Today (9 selection points, no PowOS setting)

| Where | Feature | Model today | Configured by |
|---|---|---|---|
| PowOS `lib/ai/manager/manager.py` | the manager (PowOS AI chat, assistant, keyboard chat) | Claude Code's default (no `--model`) | env `MANAGER_CLAUDE_CMD` only; **runs with `--dangerously-skip-permissions` unless `POWOS_MANAGER_SAFE=1`** (`:274`) |
| PowOS `reply_drafts.py:35`, `reply_learn.py` | keyboard AI drafts + style learning | `sonnet` | env `POWOS_DRAFTS_MODEL` |
| PowOS Settings "coding agents" | coding CLI harness | claude / opencode / codex binary | `Agents.kt`, not a model |
| PowOS legacy `lib/ai/agent.sh` | `powos ai` agents | claude, fallback ollama `llama3.2` | `config/ai/*.conf` (points at nothing) |
| claude-rate-limiter | every `claude` on the fleet | by model name: Anthropic per tenant; `powos/…` + a hardcoded `LOCAL_MODELS` → llm.pow; Codex fallback map | env + `codex-tenants.json` |
| PowStation LiteLLM (`llm.pow`) | router | voice-fast, general, flash-next, vision, coder-32b, claude-* … | `config/litellm/config.yaml` |
| gpu-195 llm-pool (llama-swap :9292) | local models | 9 profiles | config in PowOS **and** local-llm-stack (diverged) |
| agent-gateway `models.rs` | board/role agents | 7-layer resolution; now all `powos/qwen3.6-27b-a3b-coder-fixed` | `/api/settings/models` |
| SpaceTimeAI `providers.ts` | roles | provider list per role/project/fleet + Claude→Codex map | its console |
| VoiceAgent | voice brain | `vllm` qwen3-8b / `litellm` voice-fast | per session, persisted |

Duplicated: the local model list ×4, the Claude→Codex map ×2, resolution logic ×3, the llm-pool config ×2.

## Design

### 1. One catalogue — served by claude-auth
claude-auth already routes every model name (Anthropic per tenant, `powos/…` → llm.pow, Codex) and every PowOS device
already holds a tenant secret, so it is the catalogue with **no new credential**:
- `GET http://claude-auth.pow/models` (tenant secret): one list of brains — `{id, provider (anthropic|codex|local),
  harness (claude-code|codex|plain), label, caps {vision, tools, ctx, speed tier}, online, warm, cost/limit hint}` —
  merged from Anthropic models for the tenant, Codex models for its Codex tenant, and llm.pow `/v1/models` (+ llama-swap
  warm state).
- The hardcoded lists go: rate-limiter `LOCAL_MODELS` reads llm.pow; SpaceTimeAI, agent-gateway and VoiceAgent `/models`
  read this catalogue. One llm-pool config (local-llm-stack owns it; the PowOS copy is removed).

### 2. One resolver — per feature, layered
A brain = **(harness, model)**. Resolution, most specific first (agent-gateway's layering, generalised):
`this request` → `this feature on this device` → `this feature (account)` → `fleet default` → built-in default.
- Library: `lib/ai/brains` (Python for the manager/drafts; a small Kotlin/TS mirror for the app/shell) — every feature
  calls `brain_for("<feature>")` instead of hardcoding.
- Features: `manager`, `chat`, `assistant`, `keyboard.drafts`, `keyboard.learn`, `keyboard.chat`, `voice.<surface>`,
  `appapi`, `coding` (harness + model), `board.<role>` (agent-gateway roles), `summaries` (notifications/digest),
  `vision` (Live Text cloud path, screenshots).
- **Auto** is a brain too: a cheap local router model picks per request (simple → local, device action → manager,
  hard → Claude), with the rules editable.
- Harness follows the model: Claude/local models run in Claude Code (local through claude-auth's `powos/…` routing);
  Codex models run in the Codex harness via claude-auth `/codex/token`. The manager passes `--model` from the resolver.

### 3. Settings → AI (everything configurable)
Account-synced (the account realm, 4018c5d7), with a per-device override toggle:

| Setting | Default |
|---|---|
| Brain per feature (list above), picked from the catalogue with caps/online shown | manager: Claude (Sonnet); chat: same as manager; keyboard drafts: Sonnet; voice: Auto; summaries: local general |
| Auto routing rules | local decides; "ask before acting" on |
| Fallback when a brain is offline / over its limit | next in a user-ordered list (e.g. Claude → Codex → local) |
| Subscription (tenant) per feature | the device's tenant |
| Manager permissions: ask before actions / act freely | **ask** (today it's act-freely via `--dangerously-skip-permissions`) |
| Allow local models to act (tools) | on, with the permission setting above |
| Show which brain answered | on (a small label on each reply) |
| Fleet defaults (owner only) | used by agent-gateway / SpaceTimeAI roles too |

### 4. Reach and auth
`.pow` + WireGuard only. Devices authenticate with their claude-auth tenant secret (PowAuth device identity once
PowAuth issues it); llm.pow's router key never leaves claude-auth.

## Phases
### Phase 1 — catalogue + resolver + PowOS settings
- [ ] claude-auth `GET /models` (merged catalogue, online/warm), rate-limiter `LOCAL_MODELS` read from llm.pow.
- [ ] `lib/ai/brains` resolver; manager passes `--model`; drafts/learn use it (env vars become overrides only).
- [ ] Settings → AI: brain per feature, fallback order, manager permissions (default ask), "show which brain answered".
### Phase 2 — Auto + more brains in PowOS
- [ ] Auto router (local model) with editable rules.
- [ ] Codex harness for the manager; local models in the manager via claude-auth routing.
### Phase 3 — fleet on one catalogue
- [ ] agent-gateway, SpaceTimeAI, VoiceAgent read the catalogue; their hardcoded lists and the second Claude→Codex map go.
- [ ] One llm-pool config (local-llm-stack); remove the PowOS copy. Remove the legacy `powos ai` ollama path.
