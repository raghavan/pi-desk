"""
Speak the explainer's lines with Kokoro (hexgrad/Kokoro-82M), on this machine.

    python kokoro_tts.py <jobs.json> <voice> <speed>

`jobs.json` is a list of {"id", "text", "out"}; each line is written to `out`
as a 24 kHz mono WAV. The model is loaded once for all lines. For every line
the phonemes Kokoro chose are printed, so a wrong pronunciation can be seen
without listening.

Needs the `kokoro` package (build-audio.ts is told which Python has it through
KOKORO_PYTHON). The model and voice are read from the Hugging Face cache;
build-audio.ts sets HF_HUB_OFFLINE so nothing is fetched.
"""
import json
import sys
import wave

import numpy as np
from kokoro import KPipeline

SAMPLE_RATE = 24_000


def main() -> None:
    jobs_file, voice, speed = sys.argv[1], sys.argv[2], float(sys.argv[3])
    with open(jobs_file, encoding="utf-8") as handle:
        jobs = json.load(handle)

    # The first letter of a Kokoro voice name is its language: "a" is American English.
    pipeline = KPipeline(lang_code=voice[0], repo_id="hexgrad/Kokoro-82M")
    for job in jobs:
        pieces, phonemes = [], []
        # A long line comes back in several pieces; they are joined as spoken.
        for result in pipeline(job["text"], voice=voice, speed=speed):
            pieces.append(result.audio.detach().cpu().numpy())
            phonemes.append(result.phonemes)
        samples = np.concatenate(pieces)
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
        with wave.open(job["out"], "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(SAMPLE_RATE)
            out.writeframes(pcm.tobytes())
        print(json.dumps({"id": job["id"], "seconds": round(len(samples) / SAMPLE_RATE, 2), "phonemes": " ".join(phonemes)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
