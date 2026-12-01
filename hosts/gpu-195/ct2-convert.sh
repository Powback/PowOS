#!/bin/bash
# hosts/gpu-195/ct2-convert.sh <hf-model-id>... - convert Whisper checkpoints from the Hugging Face hub to
# CTranslate2 float16 for whisper-fast, into /var/lib/powos/models/ct2/<org>_<name> (skips ones already there).
# Runs in a throwaway python container (CPU only, ~1 min per large model); downloads go to the shared HF cache.
#   hosts/gpu-195/ct2-convert.sh BuzzASR/norwegian
set -euo pipefail
OUT=/var/lib/powos/models/ct2
mkdir -p "$OUT"
todo=()
for m in "$@"; do
    [[ -s "$OUT/${m//\//_}/model.bin" ]] || todo+=("$m")
done
[[ ${#todo[@]} -gt 0 ]] || exit 0
# shellcheck disable=SC2016 # expanded inside the container
podman run --rm --security-opt label=disable --memory=24g \
    -v /var/lib/powos/models/hf:/root/.cache/huggingface -v "$OUT":/ct2 \
    docker.io/library/python:3.11-slim bash -c '
        set -e
        pip install -q --root-user-action=ignore ctranslate2 "transformers>=4.56,<5" torch \
            --extra-index-url https://download.pytorch.org/whl/cpu
        for m in "$@"; do
            ct2-transformers-converter --model "$m" --output_dir "/ct2/${m//\//_}" --quantization float16 \
                --copy_files tokenizer.json preprocessor_config.json
        done' convert "${todo[@]}"
