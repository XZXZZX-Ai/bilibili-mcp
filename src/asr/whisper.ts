export const MANDARIN_SCRIPT = String.raw`
import av, numpy as np
from faster_whisper import WhisperModel
from faster_whisper.vad import get_speech_timestamps

rate = 16000
def samples():
    with av.open(sys.argv[2], format="mov", options={"protocol_whitelist": "file"}) as source:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
        for frame in source.decode(audio=0):
            for audio in resampler.resample(frame):
                yield audio.to_ndarray().ravel().astype("float32") / 32768.0
        for audio in resampler.resample(None):
            yield audio.to_ndarray().ravel().astype("float32") / 32768.0

def windows():
    data = np.empty(24 * rate, dtype=np.float32)
    start = size = 0
    for frame in samples():
        if start + size + len(frame) > 7200 * rate:
            sys.exit(43)
        while len(frame):
            if size == len(data):
                parts = get_speech_timestamps(data, min_silence_duration_ms=500)
                gaps = [(a["end"] + b["start"]) // 2 for a, b in zip(parts, parts[1:])]
                cut = gaps[-1] if gaps and gaps[-1] >= 12 * rate else size
                yield start, data[:cut]
                size -= cut
                start += cut
                data[:size] = data[cut:]
            take = min(len(frame), len(data) - size)
            data[size:size+take] = frame[:take]
            size += take
            frame = frame[take:]
    if size:
        yield start, data[:size]
    elif not start:
        sys.exit(44)

def cues(segment):
    words = segment.words or []
    cuts = [i for i in range(1, len(words)) if words[i].start - words[i-1].end >= 1]
    if not cuts or "".join(w.word for w in words).strip() != segment.text.strip():
        yield segment.start, segment.end, segment.text.strip()
        return
    first = 0
    for last in cuts + [len(words)]:
        yield words[first].start, words[last-1].end, "".join(w.word for w in words[first:last]).strip()
        first = last

def emit(row):
    print(json.dumps(row, ensure_ascii=True), flush=True)

model = WhisperModel(sys.argv[1], device=sys.argv[3], compute_type=sys.argv[4],
                     local_files_only=True, cpu_threads=4)
emit({"type":"meta", "language":"zh"})
count = 0
for start, data in windows():
    segments, _ = model.transcribe(data, language="zh", beam_size=5, vad_filter=True,
                                    word_timestamps=True, vad_parameters={"min_silence_duration_ms":500})
    for segment in segments:
        for begin, end, text in cues(segment):
            if text:
                emit({"type":"segment", "start":start/rate + begin,
                      "end":start/rate + end, "text":text})
                count += 1
emit({"type":"done", "count":count})
`;
