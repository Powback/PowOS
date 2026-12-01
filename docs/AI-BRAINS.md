# AI brains & models in PowOS — use what exists, make it a setting

Status: plan (12-01, rewritten after the owner: "we already have all of that" / "agent-gateway and SpaceTimeAI are
irrelevant for PowOS"). Rules: everything configurable, `.pow` only.

## What already exists (no new catalogue, no new resolver)
- **Model list**: `llm.pow` (PowStation LiteLLM) lists every model — local (voice-fast, general, flash-next, vision,
  coder…) and `claude-haiku` / `claude-sonnet` / `claude-opus` (routed to claude-auth). VoiceAgent's `/models` already
  serves this list to PowOS (Settings → voice, 9698b76f).
- **Routing**: claude-auth routes by model name (Anthropic per tenant; `powos/…` → llm.pow). PowOS devices already hold a
  tenant secret, so any model in the list is reachable with no new credential.
- **Voice brains**: Local = VoiceAgent `vllm`; Claude = the `litellm` provider with a `claude-*` model (works today);
  Manager = the PowOS manager via tool forwarding (docs/VOICE.md "Native tools", in progress).

## What PowOS wires (the only new work)
- [ ] **Settings → AI**: a model for each PowOS AI feature — manager/chat/assistant (text), keyboard drafts, keyboard
      style-learning, summaries — picked from the same list (VoiceAgent `/models` / llm.pow via claude-auth), with
      "online" shown. Stored like the other settings (account-synced, per-device override).
- [ ] **Manager**: `lib/ai/manager/manager.py` passes `--model <setting>` to `claude -p` (today: Claude Code's default).
- [ ] **Drafts / learning**: `reply_drafts.py` / `reply_learn.py` read the setting (env `POWOS_DRAFTS_MODEL` stays an
      override only).
- [ ] **Manager permissions** as a setting: ask before actions (default) / act freely (today it runs
      `--dangerously-skip-permissions` unless `POWOS_MANAGER_SAFE=1`).
- [ ] "Show which model answered" (small label per reply), on by default.
