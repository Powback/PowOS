#!/bin/bash
# hosts/gpu-195/install.sh - (re)deploy the realtime voice path on the GPU server gpu-195 (192.168.50.195).
# Run as the user powos on the box, from the PowOS checkout (~/Projects/PowOS, `git pull` first). Idempotent.
#
#   GPU0: voice LLM (Qwen3-8B-AWQ); weights offload to host RAM after 5 min without API requests. Monitor/games card.
#   GPU1: voice STT + TTS (since 2026-11-18) and stt-batch (the same whisper-fast, for files and dictation:
#         http://stt.pow), resident. Devices are pinned by CDI UUID name (CDI index names follow device minors).
#         llm-pool is an external prerequisite owned by local-llm-stack/hosts/gpu-195; never deployed here
#   CPU:  voice-agent (VoiceAgent backend, /ws) + voice-web (Astro UI)
#   GPU1 extras for VoiceAgent: voice-tts-velvet (VelvetVoice TTS, resident, :8890), voice-vibevoice (VibeVoice-ASR
#         with diarization, loaded on demand and freed after 10 min idle, :8003), voice-stt-granite (English STT,
#         Granite Speech 470M CTC, :8004), voice-stt-nb (Norwegian STT, BuzzASR whisper fine-tune, :8005)
#
# Everything is a rootless podman quadlet (~/.config/containers/systemd -> systemd --user, linger on, so it starts at
# boot) and a registered unit (units/gpu-195/*.json -> powos units). GPUs come from CDI: the image's
# nvidia-cdi-refresh writes /var/run/cdi/nvidia.yaml at boot and on driver changes, so no /etc/cdi copy (it would go
# stale on the next driver update). VoiceAgent is built into images from its git checkout (no bind-mounted code, no
# --reload). Plan and measurements: docs/GPU-SERVERS-PLAN.md.
#
#   ./install.sh            install/update config, rebuild the VoiceAgent images, register units, (re)start
#   ./install.sh --no-build skip the image builds
#   bench: podman run --rm --network voice --security-opt label=disable -v "$PWD/bench:/bench:ro" \
#              localhost/voiceagent-backend:latest python /bench/voice-bench.py all
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
VA="${VOICEAGENT_DIR:-$HOME/Projects/VoiceAgent}"
QUADLETS="$HOME/.config/containers/systemd"
CONF="$HOME/.config/voiceagent"
# Check installation only: do not start/reload the shared pool or probe/load models.
for asset in "$QUADLETS/llm-pool.container" "$HOME/.config/llm-pool/config.yaml" "$HOME/.config/llm-pool/flash-next.json"; do
    [[ -s "$asset" ]] || {
        echo "missing pool prerequisite $asset; install via local-llm-stack/hosts/gpu-195/install-llm-pool.sh first (pool owner)" >&2
        exit 1
    }
done

GPU_LEASE_DIR="${POWOS_GPU_LEASE_DIR:-/var/lib/powos/gpu-lease}"
mkdir -p "$QUADLETS" "$CONF" /var/lib/powos/models/{hf,torch,vllm} /var/lib/powos/voiceagent "$GPU_LEASE_DIR"
# GPU0 wake-room lease lock: voice-llm-gateway and local-llm-stack's llm-pool flock it (same path in its installer).
[[ -e "$GPU_LEASE_DIR/gpu0-wake-room.lock" ]] || : > "$GPU_LEASE_DIR/gpu0-wake-room.lock"
# Explicit ownership list: adding a quadlet must not silently adopt an external service.
for unit in voice.network voice-stt.container voice-tts.container voice-llm.container stt-batch.container voice-llm-gateway.container voice-agent.container voice-web.container voice-tts-velvet.container voice-vibevoice.container voice-stt-granite.container voice-stt-nb.container; do
    install -m 644 "$HERE/quadlets/$unit" "$QUADLETS/"
done
install -m 644 "$HERE/voiceagent.env" "$CONF/voiceagent.env"
if [[ ! -s "$CONF/secrets.env" ]]; then
    # The LiteLLM provider refuses to start with an empty key, even while unused (DEFAULT_LLM_PROVIDER=vllm).
    echo "missing $CONF/secrets.env (mode 600): LITELLM_API_KEY=<llm.pow's key, PowStation LLM_ROUTER_MASTER_KEY>" >&2
    exit 1
fi
chmod 600 "$CONF/secrets.env"

if [[ "${1:-}" != "--no-build" ]]; then
    [[ -d "$VA/.git" ]] || { echo "no VoiceAgent checkout at $VA (git clone it, branch master)" >&2; exit 1; }
    podman build -t localhost/voice-stt-fast:latest "$VA/services/whisper-fast"
    podman build -t localhost/voiceagent-backend:latest "$VA/VoiceAgentWeb/services/voice-agent"
    podman build -t localhost/voice-llm-gateway:latest -f "$HERE/voice-llm-gateway/Containerfile" "$HERE/voice-llm-gateway"
    podman build -t localhost/voiceagent-web:latest "$VA/VoiceAgentWeb"
    podman build -t localhost/voice-tts-velvet:latest "$VA/services/velvetvoice"
    podman build -t localhost/voice-vibevoice:latest --build-arg TORCH_INDEX=https://download.pytorch.org/whl/cu128 \
        --build-arg EXTRA_PIP=bitsandbytes "$VA/services/vibeVoice"
    podman build -t localhost/voice-stt-granite:latest "$VA/services/granite-speech"
    podman build -t localhost/voice-stt-nb:latest "$VA/services/whisper-fast"
fi
# VelvetVoice runs offline (HF_HUB_OFFLINE=1): fetch its small bundle (266 MB) once.
mkdir -p /var/lib/powos/models/velvetvoice
if [[ ! -s /var/lib/powos/models/velvetvoice/tts_backbone/velvet_small.pt ]]; then
    podman run --rm --security-opt label=disable -v /var/lib/powos/models/velvetvoice:/models localhost/voice-tts-velvet:latest \
        python -c 'from huggingface_hub import hf_hub_download as d; d("YatharthS/VelvetVoice", "tts_backbone/velvet_small.pt", local_dir="/models")'
fi

loginctl show-user "$USER" -p Linger | grep -q yes || loginctl enable-linger "$USER"
systemctl --user daemon-reload
# The host's unit manifests moved to the private Powback/powos-fleet repo (5a630fa4): register them from there when that
# checkout exists (POWOS_FLEET, default ~/Projects/powos-fleet), else skip - the deploy itself never depends on them.
UNITS_DIR="${POWOS_FLEET:-$HOME/Projects/powos-fleet}/units/gpu-195"
[[ -d "$UNITS_DIR" ]] || UNITS_DIR="$REPO/units/gpu-195"
for m in "$UNITS_DIR"/*.json; do
    [[ -e "$m" ]] || { echo "units: no gpu-195 manifests found (powos-fleet not checked out) - skipping registration"; break; }
    [[ "${m##*/}" != llm-pool.json ]] || continue  # external owner; preserve its registered record
    python3 "$REPO/lib/apps/powos-units" register "$m"
done
systemctl --user start voice-stt.service voice-tts.service voice-llm.service stt-batch.service voice-llm-gateway.service
# VibeVoice-ASR runs offline from the shared HF cache: fetch its 16.7 GB of weights once.
if [[ ! -d /var/lib/powos/models/hf/hub/models--microsoft--VibeVoice-ASR-HF/snapshots ]]; then
    podman run --rm --security-opt label=disable -v /var/lib/powos/models/hf:/root/.cache/huggingface \
        localhost/voice-vibevoice:latest python -c 'from huggingface_hub import snapshot_download as d; d("microsoft/VibeVoice-ASR-HF")'
fi
# voice-stt-granite runs offline from the shared HF cache; voice-stt-nb needs its CTranslate2 conversion.
if [[ ! -d /var/lib/powos/models/hf/hub/models--ibm-granite--granite-speech-5.0-470m-turboctc/snapshots ]]; then
    podman run --rm --security-opt label=disable -v /var/lib/powos/models/hf:/root/.cache/huggingface \
        localhost/voice-stt-granite:latest python -c 'from huggingface_hub import snapshot_download as d; d("ibm-granite/granite-speech-5.0-470m-turboctc")'
fi
"$HERE/ct2-convert.sh" BuzzASR/norwegian
systemctl --user start voice-tts-velvet.service voice-vibevoice.service voice-stt-granite.service voice-stt-nb.service
systemctl --user restart voice-agent.service voice-web.service
echo "voice path up: http://voiceagent.pow (Traefik on .100), backend :9000, stt :8000, tts :8880, llm :8100; velvet tts :8890; vibevoice :8003; stt granite :8004; stt nb :8005; stt.pow :8001; llm-gpu.pow :9292"
