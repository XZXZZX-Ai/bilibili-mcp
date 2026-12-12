export const NANO_SCRIPT = String.raw`
def deny_external(event, args):
    if event == "subprocess.Popen":
        raise FileNotFoundError("external executables disabled")
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "urllib.Request"):
        raise RuntimeError("offline only")
sys.addaudithook(deny_external)
import contextlib
out = sys.stdout
with contextlib.redirect_stdout(sys.stderr):
    try:
        import av, torch, numpy as np
        from funasr import AutoModel
    except ImportError:
        sys.exit(41)
    device = sys.argv[3]
    if device == "cuda" and not torch.cuda.is_available():
        sys.exit(42)
    model = AutoModel(model=sys.argv[1], hub="hf", device=device, ncpu=4,
                      trust_remote_code=False, disable_update=True, disable_pbar=True)
    if next(model.model.parameters()).device.type != device:
        sys.exit(42)
    def samples():
        if sys.argv[5] == "probe":
            yield np.zeros(16000, dtype=np.float32)
            return
        with av.open(sys.argv[2], format="mov", options={"protocol_whitelist": "file"}) as source:
            resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
            for frame in source.decode(audio=0):
                for audio in resampler.resample(frame):
                    yield audio.to_ndarray().ravel().astype("float32") / 32768.0
            for audio in resampler.resample(None):
                yield audio.to_ndarray().ravel().astype("float32") / 32768.0
    def windows():
        block = np.empty(int(sys.argv[4]) * 16000, dtype=np.float32)
        cursor = 0
        for sample in samples():
            while len(sample):
                size = min(len(block) - cursor, len(sample))
                block[cursor:cursor + size] = sample[:size]
                sample = sample[size:]
                cursor += size
                if cursor == len(block):
                    yield block
                    cursor = 0
        if cursor:
            yield block[:cursor]
    def emit(row):
        print(json.dumps(row, ensure_ascii=True), file=out, flush=True)
    emit({"type":"meta", "language":"zh"})
    count = offset = 0
    for data in windows():
        end = offset + len(data)
        if end > 7200 * 16000:
            sys.exit(43)
        raw = model.generate(input=[torch.from_numpy(data)], cache={}, language="中文", itn=True,
                             llm_dtype="bf16" if device == "cuda" else "fp32", batch_size=1)
        if not isinstance(raw, list) or len(raw) != 1 or not isinstance(raw[0], dict) or not isinstance(raw[0].get("text"), str):
            sys.exit(44)
        text = raw[0]["text"].strip()
        if text:
            emit({"type":"segment","start":offset/16000,"end":end/16000,"text":text})
            count += 1
        offset = end
    if not offset:
        sys.exit(44)
    emit({"type":"done","count":count})
`;
