import { MAX_ASR_DURATION_SECONDS } from "../bilibili/playback.js";
import { ValidationError } from "../utils/errors.js";

export interface RecognitionRange {
  start_seconds: number;
  end_seconds: number;
}

export const WHISPER_SAMPLE_RATE = 16_000;
const PADDING_SECONDS = 5;

export function recognitionWindow(range: RecognitionRange | undefined, durationSeconds: number) {
  const sample = (seconds: number) => Math.round(seconds * WHISPER_SAMPLE_RATE);
  if (!range) {
    return {
      first: 0, offsetSeconds: 0, seconds: durationSeconds,
      limit: sample(MAX_ASR_DURATION_SECONDS), required: sample(Math.max(0, durationSeconds - 1)),
    };
  }
  const { start_seconds: start, end_seconds: end } = range;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end ||
      !Number.isFinite(durationSeconds) || durationSeconds <= 0 || end > durationSeconds) {
    throw new ValidationError("The recognition interval must overlap the selected Part.");
  }
  const first = sample(Math.max(0, start - PADDING_SECONDS));
  const limit = sample(Math.min(durationSeconds, end + PADDING_SECONDS));
  return {
    first, limit, required: sample(end),
    offsetSeconds: first / WHISPER_SAMPLE_RATE,
    seconds: (limit - first) / WHISPER_SAMPLE_RATE,
  };
}

const WHISPER_INPUT = String.raw`
import av, numpy as np
from faster_whisper import WhisperModel

rate = ${WHISPER_SAMPLE_RATE}
first, limit = (int(sys.argv[5]), int(sys.argv[6])) if len(sys.argv) > 5 else (0, None)

def decoded():
    with av.open(sys.argv[2], format="mov", options={"protocol_whitelist": "file"}) as source:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
        for frame in source.decode(audio=0):
            for audio in resampler.resample(frame):
                yield audio
        for audio in resampler.resample(None):
            yield audio

def samples():
    cursor = None
    for audio in decoded():
        if audio.pts is None or audio.time_base is None:
            sys.exit(45)
        at = round(audio.pts * audio.time_base * rate)
        if cursor is None:
            if at > first:
                sys.exit(45)
            cursor = at
        elif abs(at - cursor) > 1:
            sys.exit(45)
        frame = audio.to_ndarray().ravel().astype("float32") / 32768.0
        after = cursor + len(frame)
        check_samples((after if limit is None else min(after, limit)) - first)
        if after > first:
            yield frame[max(0, first - cursor):None if limit is None else limit - cursor]
        if limit is not None and after >= limit:
            return
        cursor = after

def emit(row):
    print(json.dumps(row, ensure_ascii=True), flush=True)
`;

export const CLASSIC_WHISPER_SCRIPT = WHISPER_INPUT + String.raw`
import io
model = WhisperModel(sys.argv[1], device=sys.argv[3], compute_type=sys.argv[4], local_files_only=True)
pcm = io.BytesIO()
for frame in samples():
    pcm.write(frame)
audio = np.frombuffer(pcm.getbuffer(), dtype=np.float32)
if not len(audio):
    sys.exit(44)
segments, info = model.transcribe(audio, beam_size=5)
emit({"type":"meta", "language":info.language if isinstance(info.language, str) else None})
count = 0
for segment in segments:
    text = segment.text.strip()
    if text:
        emit({"type":"segment", "start":segment.start, "end":segment.end, "text":text})
        count += 1
emit({"type":"done", "count":count, "samples":len(audio)})
`;

export const WINDOWED_WHISPER_SCRIPT = WHISPER_INPUT + String.raw`
from faster_whisper.vad import get_speech_timestamps
mandarin = limit is None or sys.argv[7] == "mandarin"

def windows():
    data = np.empty(24 * rate, dtype=np.float32)
    start, size = first, 0
    for frame in samples():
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
    elif start == first:
        sys.exit(44 if limit is None else 45)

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

model = WhisperModel(sys.argv[1], device=sys.argv[3], compute_type=sys.argv[4],
                     local_files_only=True, cpu_threads=4)
language = "zh" if mandarin else None
if mandarin:
    emit({"type":"meta", "language":language})
count = consumed = 0
for start, data in windows():
    consumed += len(data)
    if mandarin:
        segments, _ = model.transcribe(data, language="zh", beam_size=5, vad_filter=True,
                                        word_timestamps=True, vad_parameters={"min_silence_duration_ms":500})
    else:
        segments, info = model.transcribe(data, language=language, beam_size=5, word_timestamps=True)
        if language is None:
            language = info.language
            emit({"type":"meta", "language":language})
    for segment in segments:
        for begin, end, text in cues(segment):
            if text:
                emit({"type":"segment", "start":(start + round(begin*rate))/rate,
                      "end":(start + round(end*rate))/rate, "text":text})
                count += 1
emit({"type":"done", "count":count, "samples":consumed})
`;
