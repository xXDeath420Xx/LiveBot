#!/usr/bin/env python3
"""CertiFried highlights: find loud moments, laughter, shouting and cheering in the owner's own local stream recording.

Runs in WSL on the owner's PC (RTX 5080). Reads the file through ffmpeg (16 kHz mono, streamed in 10-minute chunks; nothing is
written to disk) and prints one JSON object on stdout:

    {"duration_s": 7215.4, "peaks": [{"t": 3721.0, "kind": "laugh", "score": 0.82}, ...], "model": "...", "device": "cuda"}

t is seconds from the start of the file. Only these numbers leave the PC; the audio never does.

Model: MIT/ast-finetuned-audioset-10-10-0.4593 (Audio Spectrogram Transformer, BSD-3-Clause), pinned to a commit, AudioSet
classes grouped into laugh / shout / cheer. Loudness: 1-second RMS against the rolling 5-minute median.
Usage: analyze.py <input file> [--cpu]
"""
import json
import os
import subprocess
import sys

os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
os.environ.setdefault('TRANSFORMERS_NO_ADVISORY_WARNINGS', '1')

import numpy as np  # noqa: E402

MODEL = 'MIT/ast-finetuned-audioset-10-10-0.4593'
REVISION = 'f826b80d28226b62986cc218e5cec390b1096902'
SR = 16000
CHUNK_S = 600
WIN_S = 10.0
HOP_S = 5.0
GROUPS = {
    'laugh': ['Laughter', 'Baby laughter', 'Giggle', 'Snicker', 'Belly laugh', 'Chuckle, chortle'],
    'shout': ['Shout', 'Yell', 'Screaming', 'Battle cry', 'Children shouting', 'Bellow', 'Whoop'],
    'cheer': ['Cheering', 'Applause', 'Clapping', 'Crowd'],
}
THRESH = {'laugh': 0.30, 'shout': 0.30, 'cheer': 0.35}
MAX_PER_KIND = 150


def chunks(path):
    cmd = ['ffmpeg', '-nostdin', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-']
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    need = CHUNK_S * SR * 4
    try:
        while True:
            buf = p.stdout.read(need)
            if not buf:
                break
            yield np.frombuffer(buf[: len(buf) - len(buf) % 4], dtype=np.float32)
    finally:
        p.stdout.close()
        p.wait()
        if p.returncode not in (0, None):
            raise RuntimeError('ffmpeg could not read the file (exit %s)' % p.returncode)


def merge(peaks, gap):
    peaks.sort(key=lambda p: p['t'])
    out = []
    for p in peaks:
        if out and p['kind'] == out[-1]['kind'] and p['t'] - out[-1]['t'] <= gap:
            if p['score'] > out[-1]['score']:
                out[-1] = p
            continue
        out.append(p)
    return out


def loudness_peaks(db):
    """db: 1-second RMS dBFS values. A peak is 9 dB over the rolling 5-minute median and louder than -30 dBFS."""
    out = []
    n = len(db)
    for i in range(n):
        lo, hi = max(0, i - 150), min(n, i + 150)
        med = float(np.median(db[lo:hi]))
        over = db[i] - (med + 9.0)
        if over > 0 and db[i] > -30.0:
            out.append({'t': float(i), 'kind': 'loud', 'score': round(min(1.0, 0.5 + over / 12.0), 3)})
    return merge(out, 10.0)


def load_model(device):
    from transformers import ASTFeatureExtractor, ASTForAudioClassification
    kw = {'revision': REVISION}
    try:
        fe = ASTFeatureExtractor.from_pretrained(MODEL, local_files_only=True, **kw)
        model = ASTForAudioClassification.from_pretrained(MODEL, local_files_only=True, **kw)
    except Exception:
        fe = ASTFeatureExtractor.from_pretrained(MODEL, **kw)
        model = ASTForAudioClassification.from_pretrained(MODEL, **kw)
    model = model.to(device)
    model.train(False)
    if device == 'cuda':
        model = model.half()
    return fe, model


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    if not args:
        print('usage: analyze.py <file> [--cpu]', file=sys.stderr)
        return 2
    path = args[0]
    import torch

    device = 'cpu' if '--cpu' in sys.argv or not torch.cuda.is_available() else 'cuda'
    fe, model = load_model(device)
    labels = model.config.id2label
    idx = {k: [int(i) for i, name in labels.items() if name in names] for k, names in GROUPS.items()}

    win = int(WIN_S * SR)
    hop = int(HOP_S * SR)
    db_all = []
    found = {k: [] for k in GROUPS}
    offset = 0.0
    carry = np.zeros(0, dtype=np.float32)
    total = 0
    for chunk in chunks(path):
        total += len(chunk)
        sec = len(chunk) // SR
        if sec:
            frames = chunk[: sec * SR].reshape(sec, SR).astype(np.float64)
            rms = np.sqrt(np.mean(frames ** 2, axis=1)) + 1e-9
            db_all.extend((20 * np.log10(rms)).tolist())
        audio = np.concatenate([carry, chunk])
        base = offset - len(carry) / SR
        starts = list(range(0, max(0, len(audio) - win) + 1, hop)) if len(audio) >= win else []
        batch, times = [], []
        for s in starts:
            batch.append(audio[s: s + win])
            times.append(base + s / SR + WIN_S / 2)
            if len(batch) == 16 or s == starts[-1]:
                feats = fe(batch, sampling_rate=SR, return_tensors='pt')['input_values'].to(device)
                if device == 'cuda':
                    feats = feats.half()
                with torch.no_grad():
                    probs = torch.sigmoid(model(feats).logits.float()).cpu().numpy()
                for row, t in zip(probs, times):
                    for k, ids in idx.items():
                        sc = float(row[ids].max()) if ids else 0.0
                        if sc >= THRESH[k]:
                            found[k].append({'t': round(t, 1), 'kind': k, 'score': round(sc, 3)})
                batch, times = [], []
        consumed = (starts[-1] + hop) if starts else 0
        carry = audio[consumed:] if consumed < len(audio) else np.zeros(0, dtype=np.float32)
        offset += len(chunk) / SR

    peaks = []
    for k, lst in found.items():
        lst = merge(lst, 12.0)
        lst.sort(key=lambda p: -p['score'])
        peaks.extend(lst[:MAX_PER_KIND])
    loud = loudness_peaks(np.array(db_all)) if db_all else []
    loud.sort(key=lambda p: -p['score'])
    peaks.extend(loud[:MAX_PER_KIND])
    peaks.sort(key=lambda p: p['t'])
    print(json.dumps({'duration_s': round(total / SR, 1), 'peaks': peaks, 'model': MODEL + '@' + REVISION[:8], 'device': device}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
