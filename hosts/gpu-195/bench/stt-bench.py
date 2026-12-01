#!/usr/bin/env python3
"""STT bench: WER/CER + warm latency per clip against OpenAI-style /v1/audio/transcriptions servers.

Data on gpu-195: ~/trials/stt-bench/fleurs (selection.json + clips/: 10 FLEURS test clips each of en_us and nb_no,
4-10 s, spread over that range, 16 kHz PCM16; from huggingface.co/datasets/google/fleurs data/<lang>/test.tsv + audio).
Run in a container with transformers on the voice network, e.g. from ~/trials/stt-bench:
    podman run --rm --network voice --security-opt label=disable -v /var/lib/powos/models/hf:/root/.cache/huggingface \
        -v $PWD:/b -w /b -e OUT=/b/res.json localhost/voice-tts-velvet:latest python stt-bench.py \
        fleurs/selection.json fleurs/clips granite=http://voice-stt-granite:8004 nb=http://voice-stt-nb:8005

    python3 stt-bench.py selection.json clips/ name=url[,lang] ...   (stdlib only; run in a container on `voice`)
spec = name=url[,en+no] (languages to run; default both). The language code (en / no) is sent with each request.
Each server: 1 untimed first request, then every clip twice; median/p90 over all timed requests.
Normalisation: Whisper's EnglishTextNormalizer for English (spelling variants, numbers), BasicTextNormalizer for
Norwegian (lowercase, punctuation) - transformers + huggingface_hub needed, else a stdlib approximation.
"""
import json, re, statistics, sys, time, unicodedata, urllib.request, uuid, os

try:  # Whisper's normalisers (as the Open ASR leaderboard uses): spellings, numbers, punctuation
    from huggingface_hub import hf_hub_download
    from transformers.models.whisper.english_normalizer import BasicTextNormalizer, EnglishTextNormalizer
    _EN = EnglishTextNormalizer(json.load(open(hf_hub_download("openai/whisper-large-v3", "normalizer.json"))))
    _BASIC = BasicTextNormalizer()
except Exception as exc:  # stdlib fallback
    print("whisper normalisers unavailable:", exc, file=sys.stderr)
    _EN = _BASIC = None

def norm(s, lang="en"):
    if _EN is not None:
        return (_EN(s) if lang == "en" else _BASIC(s)).split()
    s = unicodedata.normalize("NFKC", s).lower()
    s = re.sub(r"[^\w\s'-]|_", " ", s)
    s = s.replace("-", " ").replace("'", "")
    return s.split()

def ed(a, b):
    d = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        p, d[0] = d[0], i
        for j in range(1, len(b) + 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] != b[j - 1]))
    return d[len(b)]

def post(url, path, lang):
    data = open(path, "rb").read()
    b = uuid.uuid4().hex
    parts = [("model", "whisper-1"), ("response_format", "json")] + ([("language", lang)] if lang else [])
    body = b"".join(f"--{b}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode() for k, v in parts)
    body += f"--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.wav\"\r\nContent-Type: audio/wav\r\n\r\n".encode() + data + f"\r\n--{b}--\r\n".encode()
    req = urllib.request.Request(url + "/v1/audio/transcriptions", body, {"Content-Type": f"multipart/form-data; boundary={b}"})
    t = time.perf_counter()
    with urllib.request.urlopen(req, timeout=600) as r:
        out = json.load(r)
    return out.get("text", ""), (time.perf_counter() - t) * 1000

sel = json.load(open(sys.argv[1])); clips = sys.argv[2]
results = {}
for spec in sys.argv[3:]:
    name, rest = spec.split("=", 1)
    url, _, langs = rest.partition(",")
    t0 = time.perf_counter(); post(url, os.path.join(clips, sel["en_us"][0]["clip"]), None); first = (time.perf_counter() - t0) * 1000
    res = {"first_ms": round(first)}
    for lang_key, code in (("en_us", "en"), ("nb_no", "no")):
        if langs and code not in langs.split("+"):
            continue
        send = code
        lat, we, wn, ce, cn, texts = [], 0, 0, 0, 0, []
        for o in sel[lang_key]:
            p = os.path.join(clips, o["clip"])
            text, ms = post(url, p, send if send else None)
            _, ms2 = post(url, p, send if send else None)
            lat += [ms, ms2]
            r, h = norm(o["text"], code), norm(text, code)
            we += ed(r, h); wn += len(r)
            rc, hc = " ".join(r), " ".join(h)
            ce += ed(list(rc), list(hc)); cn += len(rc)
            texts.append({"clip": o["clip"], "ref": o["text"], "hyp": text, "ms": round(min(ms, ms2))})
        lat.sort()
        res[lang_key] = {"wer": round(100 * we / wn, 2), "cer": round(100 * ce / cn, 2),
                         "median_ms": round(statistics.median(lat)), "p90_ms": round(lat[int(0.9 * (len(lat) - 1))]),
                         "texts": texts}
        print(f"{name:14s} {lang_key}: WER {res[lang_key]['wer']:6.2f}  CER {res[lang_key]['cer']:6.2f}  "
              f"median {res[lang_key]['median_ms']} ms  p90 {res[lang_key]['p90_ms']} ms", flush=True)
    results[name] = res
json.dump(results, open(os.environ.get("OUT", "/tmp/stt-bench.json"), "w"), indent=1, ensure_ascii=False)
