import { MAX_ASR_DURATION_SECONDS } from "../bilibili/playback.js";
import { ValidationError } from "../utils/errors.js";

export interface RecognitionRange {
  start_seconds: number;
  end_seconds: number;
}

export const WHISPER_SAMPLE_RATE = 16_000;
export const PADDING_SECONDS = 5;
export const SEEK_PREROLL_SECONDS = 2;
export const MAX_PTS_JITTER_SAMPLES = 800;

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

const WHISPER_DECODE_HELPER = String.raw`
import contextlib

class SeekFallback(Exception):
    pass

def decode_pcm(audio_path, first, limit, check_budget, fail_audio):
    def decoded(allow_seek):
        try:
            ctx = av.open(audio_path, format="mov", options={"protocol_whitelist": "file"})
        except Exception as err:
            fail_audio("audio_open_failed", err)
            return
        with ctx as source:
            if allow_seek and first > 0:
                target = max(0.0, (first - seek_preroll) / rate)
                streams = getattr(source, "streams", None)
                audio_streams = getattr(streams, "audio", None) if streams is not None else None
                stream = audio_streams[0] if audio_streams else None
                try:
                    stream_tb = getattr(stream, "time_base", None) if stream is not None else None
                    if stream is not None and stream_tb is not None and float(stream_tb) > 0:
                        source.seek(int(target / float(stream_tb)), backward=True, stream=stream)
                    else:
                        av_tb = getattr(av, "time_base", 1_000_000)
                        source.seek(int(target * float(av_tb)), backward=True)
                except Exception as err:
                    raise SeekFallback() from err
            resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
            seen_frame = False
            try:
                for frame in source.decode(audio=0):
                    seen_frame = True
                    for audio in resampler.resample(frame):
                        yield audio, False
                for audio in resampler.resample(None):
                    yield audio, True
            except SeekFallback:
                raise
            except Exception as err:
                if allow_seek and not seen_frame:
                    raise SeekFallback() from err
                fail_audio("audio_decode_failed", err)

    def read_samples(allow_seek):
        cursor = None
        yielded = False
        emitted = 0
        with contextlib.closing(decoded(allow_seek)) as stream_frames:
            for audio, is_flush in stream_frames:
                if audio.pts is None or audio.time_base is None:
                    if is_flush and cursor is not None:
                        at = cursor
                    elif allow_seek and not yielded:
                        raise SeekFallback()
                    else:
                        fail_audio("missing_pts")
                else:
                    at = round(audio.pts * audio.time_base * rate)
                if cursor is None:
                    if allow_seek and at > first:
                        raise SeekFallback()
                    if at > first + max_pts_jitter:
                        fail_audio("pts_discontinuity")
                    cursor = at
                elif abs(at - cursor) > max_pts_jitter:
                    if allow_seek and not yielded:
                        raise SeekFallback()
                    fail_audio("pts_discontinuity")
                frame = audio.to_ndarray().ravel().astype("float32") / 32768.0
                if not len(frame):
                    continue
                if limit is not None and cursor >= limit:
                    return
                after = cursor + len(frame)
                if after > first:
                    chunk = frame[max(0, first - cursor):None if limit is None else limit - cursor]
                    if len(chunk):
                        emitted += len(chunk)
                        check_budget(emitted)
                        yielded = True
                        yield chunk
                if limit is not None and after >= limit:
                    return
                cursor = after
        if allow_seek and not yielded:
            raise SeekFallback()

    pcm = io.BytesIO()
    if first > 0:
        try:
            for chunk in read_samples(True):
                pcm.write(chunk)
            return np.frombuffer(pcm.getbuffer(), dtype=np.float32)
        except SeekFallback:
            pcm = io.BytesIO()
    for chunk in read_samples(False):
        pcm.write(chunk)
    return np.frombuffer(pcm.getbuffer(), dtype=np.float32)
`;

const WHISPER_VAD_HELPER = String.raw`
def measure_active_speech_samples(audio):
    fw_vad = sys.modules.get("faster_whisper.vad")
    if fw_vad is None:
        try:
            import faster_whisper.vad as fw_vad
        except Exception:
            return None
    get_ts = getattr(fw_vad, "get_speech_timestamps", None)
    if get_ts is None:
        return None
    vad_options_cls = getattr(fw_vad, "VadOptions", None)
    if vad_options_cls is not None:
        try:
            spans = get_ts(audio, vad_options=vad_options_cls(min_silence_duration_ms=500))
        except TypeError:
            spans = get_ts(audio, min_silence_duration_ms=500)
    else:
        spans = get_ts(audio, min_silence_duration_ms=500)
    total = 0
    for span in spans or ():
        span_start = int(span["start"])
        span_end = int(span["end"])
        if span_end > span_start:
            total += span_end - span_start
    return total
`;

export const WHISPER_SCRIPT = String.raw`
import io, math
import av, numpy as np
from faster_whisper import WhisperModel

rate = ${WHISPER_SAMPLE_RATE}
seek_preroll = ${SEEK_PREROLL_SECONDS} * rate
max_pts_jitter = ${MAX_PTS_JITTER_SAMPLES}
first, limit = (int(sys.argv[5]), int(sys.argv[6])) if len(sys.argv) > 5 else (0, None)
raw_max_active = os.environ.get("ASR_MAX_ACTIVE_SPEECH_SAMPLES")
max_active_speech_samples = int(raw_max_active) if raw_max_active is not None and raw_max_active != "" else None
biasing_prompt = os.environ.get("ASR_BIASING_PROMPT")
${WHISPER_DECODE_HELPER}
${WHISPER_VAD_HELPER}
def fail_audio(reason, err=None):
    if reason == "audio_open_failed" and err is not None:
        raise err
    sys.exit(45)

def emit(row):
    print(json.dumps(row, ensure_ascii=True), flush=True)

model = WhisperModel(
    sys.argv[1],
    device=sys.argv[3],
    compute_type=sys.argv[4],
    local_files_only=True,
    cpu_threads=4,
)
audio = decode_pcm(sys.argv[2], first, limit, check_samples, fail_audio)
if not len(audio):
    sys.exit(44 if limit is None else 45)
vad_active_samples = measure_active_speech_samples(audio)
if vad_active_samples == 0:
    emit({"type": "meta", "language": None})
    emit({
        "type": "done",
        "count": 0,
        "samples": len(audio),
        "active_speech_seconds": 0.0,
        "limitations": ["empty_speech"],
    })
    sys.exit(0)
if max_active_speech_samples is not None and vad_active_samples is not None and vad_active_samples > max_active_speech_samples:
    sys.exit(46)
bias_kwargs = (
    {"initial_prompt": biasing_prompt}
    if isinstance(biasing_prompt, str) and len(biasing_prompt) > 0
    else {}
)
segments, info = model.transcribe(
    audio,
    language=None,
    beam_size=5,
    vad_filter=True,
    vad_parameters={"min_silence_duration_ms": 500},
    condition_on_previous_text=False,
    compression_ratio_threshold=2.4,
    log_prob_threshold=-1.0,
    no_speech_threshold=0.6,
    **bias_kwargs,
)
if vad_active_samples is not None:
    active_speech_seconds = vad_active_samples / rate
else:
    raw_active = getattr(info, "duration_after_vad", None)
    active_speech_seconds = (
        float(raw_active)
        if not isinstance(raw_active, bool)
        and isinstance(raw_active, (int, float))
        and math.isfinite(raw_active)
        and raw_active >= 0
        else None
    )
    if (
        max_active_speech_samples is not None
        and active_speech_seconds is not None
        and round(active_speech_seconds * rate) > max_active_speech_samples
    ):
        sys.exit(46)
language = getattr(info, "language", None)
emit({"type": "meta", "language": language if isinstance(language, str) and language else None})
count = 0
min_start = first / rate
max_end = (first + len(audio)) / rate
for segment in segments:
    text = segment.text.strip()
    if not text:
        continue
    start = min(max_end, max(min_start, (first + round(segment.start * rate)) / rate))
    end = min(max_end, max(start, (first + round(segment.end * rate)) / rate))
    emit({"type": "segment", "start": start, "end": end, "text": text})
    count += 1
done_row = {"type": "done", "count": count, "samples": len(audio)}
if active_speech_seconds is not None:
    done_row["active_speech_seconds"] = active_speech_seconds
if count == 0:
    done_row["limitations"] = ["empty_speech"]
emit(done_row)
`;

export const WHISPER_WORKER_SCRIPT = String.raw`
import io, json, math, os, queue, sys, threading, time

rate = ${WHISPER_SAMPLE_RATE}
seek_preroll = ${SEEK_PREROLL_SECONDS} * rate
max_pts_jitter = ${MAX_PTS_JITTER_SAMPLES}
max_total_samples = ${MAX_ASR_DURATION_SECONDS * WHISPER_SAMPLE_RATE}

cmd_queue = queue.Queue()

def _watch_stdin():
    try:
        stdin_buf = sys.stdin.buffer
        while True:
            raw = stdin_buf.readline()
            if not raw:
                os._exit(0)
            cmd_queue.put(raw.decode("utf-8"))
    except BaseException:
        os._exit(0)

threading.Thread(target=_watch_stdin, daemon=True).start()

def emit(row):
    print(json.dumps(row, ensure_ascii=True), flush=True)

class WorkerRequestError(Exception):
    def __init__(self, code, reason):
        super().__init__(reason)
        self.code = code
        self.reason = reason

try:
    raw_init = cmd_queue.get(timeout=30.0)
except queue.Empty:
    os._exit(0)

init = json.loads(raw_init)
if not isinstance(init, dict) or init.get("type") != "init":
    sys.exit(2)

model_path = init["model_path"]
device = init["device"]
compute_type = init["compute_type"]
raw_idle_ttl = init.get("idle_ttl_ms", 120000)
if isinstance(raw_idle_ttl, bool) or not isinstance(raw_idle_ttl, (int, float)) or not math.isfinite(raw_idle_ttl) or raw_idle_ttl < 0:
    raw_idle_ttl = 120000
idle_watchdog_seconds = (float(raw_idle_ttl) / 1000.0) + 5.0

load_started = time.monotonic()
import av, numpy as np
from faster_whisper import WhisperModel
${WHISPER_DECODE_HELPER}
${WHISPER_VAD_HELPER}
model = WhisperModel(
    model_path,
    device=device,
    compute_type=compute_type,
    local_files_only=True,
    cpu_threads=4,
)
load_ms = max(0, int(round((time.monotonic() - load_started) * 1000)))
emit({"type": "ready", "engine": "faster-whisper", "load_ms": load_ms})

def run_job(msg):
    req_id = msg["id"]
    audio_path = msg["audio_path"]
    first = int(msg["first_sample"])
    limit = None if msg["limit_sample"] is None else int(msg["limit_sample"])
    raw_max_audio = msg.get("max_audio_samples")
    max_audio_samples = None if raw_max_audio is None else int(raw_max_audio)
    raw_max_active = msg.get("max_active_speech_samples")
    max_active_speech_samples = None if raw_max_active is None else int(raw_max_active)
    biasing_prompt = msg.get("biasing_prompt")

    def check_budget(count):
        if count > max_total_samples:
            raise WorkerRequestError("ASR_LIMIT_EXCEEDED", "max_audio_limit")
        if max_audio_samples is not None and count > max_audio_samples:
            raise WorkerRequestError("ASR_BUDGET_EXCEEDED", "audio_budget_exceeded")

    def fail_audio(reason, err=None):
        raise WorkerRequestError("ASR_AUDIO_UNAVAILABLE", reason) from err

    audio = decode_pcm(audio_path, first, limit, check_budget, fail_audio)
    if not len(audio):
        if limit is None:
            raise WorkerRequestError("ASR_OUTPUT_INVALID", "empty_audio")
        raise WorkerRequestError("ASR_AUDIO_UNAVAILABLE", "empty_audio")

    infer_started = time.monotonic()
    vad_active_samples = measure_active_speech_samples(audio)
    if vad_active_samples == 0:
        infer_ms = max(0, int(round((time.monotonic() - infer_started) * 1000)))
        emit({"type": "meta", "id": req_id, "language": None})
        emit({
            "type": "done",
            "id": req_id,
            "count": 0,
            "samples": len(audio),
            "active_speech_seconds": 0.0,
            "limitations": ["empty_speech"],
            "infer_ms": infer_ms,
        })
        return
    if (
        max_active_speech_samples is not None
        and vad_active_samples is not None
        and vad_active_samples > max_active_speech_samples
    ):
        raise WorkerRequestError("ASR_BUDGET_EXCEEDED", "active_speech_budget_exceeded")

    bias_kwargs = (
        {"initial_prompt": biasing_prompt}
        if isinstance(biasing_prompt, str) and len(biasing_prompt) > 0
        else {}
    )
    segments, info = model.transcribe(
        audio,
        language=None,
        beam_size=5,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 500},
        condition_on_previous_text=False,
        compression_ratio_threshold=2.4,
        log_prob_threshold=-1.0,
        no_speech_threshold=0.6,
        **bias_kwargs,
    )
    if vad_active_samples is not None:
        active_speech_seconds = vad_active_samples / rate
    else:
        raw_active = getattr(info, "duration_after_vad", None)
        active_speech_seconds = (
            float(raw_active)
            if not isinstance(raw_active, bool)
            and isinstance(raw_active, (int, float))
            and math.isfinite(raw_active)
            and raw_active >= 0
            else None
        )
        if (
            max_active_speech_samples is not None
            and active_speech_seconds is not None
            and round(active_speech_seconds * rate) > max_active_speech_samples
        ):
            raise WorkerRequestError("ASR_BUDGET_EXCEEDED", "active_speech_budget_exceeded")

    language = getattr(info, "language", None)
    emit({
        "type": "meta",
        "id": req_id,
        "language": language if isinstance(language, str) and language else None,
    })
    count = 0
    min_start = first / rate
    max_end = (first + len(audio)) / rate
    for segment in segments:
        text = segment.text.strip()
        if not text:
            continue
        start = min(max_end, max(min_start, (first + round(segment.start * rate)) / rate))
        end = min(max_end, max(start, (first + round(segment.end * rate)) / rate))
        emit({"type": "segment", "id": req_id, "start": start, "end": end, "text": text})
        count += 1
    infer_ms = max(0, int(round((time.monotonic() - infer_started) * 1000)))
    limitations = ["empty_speech"] if count == 0 else []
    emit({
        "type": "done",
        "id": req_id,
        "count": count,
        "samples": len(audio),
        "active_speech_seconds": active_speech_seconds,
        "limitations": limitations,
        "infer_ms": infer_ms,
    })

reserved = True
while True:
    try:
        raw_msg = cmd_queue.get(timeout=None if reserved else idle_watchdog_seconds)
    except queue.Empty:
        os._exit(0)
    msg = json.loads(raw_msg)
    if not isinstance(msg, dict):
        sys.exit(2)
    msg_type = msg.get("type")
    if msg_type == "shutdown":
        break
    if msg_type == "reserve":
        reserved = True
        continue
    if msg_type == "release":
        reserved = False
        continue
    if msg_type != "transcribe":
        sys.exit(2)
    req_id = msg.get("id")
    try:
        run_job(msg)
    except WorkerRequestError as err:
        emit({"type": "error", "id": req_id, "code": err.code, "reason": err.reason})
    except Exception:
        emit({"type": "error", "id": req_id, "code": "ASR_TRANSCRIPTION_FAILED", "reason": "runtime_error"})
        break
`;
