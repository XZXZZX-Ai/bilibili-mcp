export type AsrPreset = "on-demand" | "smart" | "local-first";

export function recognitionPlan(preset: AsrPreset, fallback?: boolean, force?: boolean) {
  if (force) return "force";
  if (fallback !== undefined) return fallback ? "fallback" : "on-demand";
  if (force === false && preset === "local-first") return "smart";
  return preset;
}

export const AUTOMATIC_RECOGNITION_MS = 120_000;
const UNMEASURED_AUDIO_SECONDS = 120;

export class RecognitionBudget {
  private readonly rates = new Map<string, number[]>();

  record(identity: string, audioSeconds: number, elapsedMs: number) {
    if (!Number.isFinite(audioSeconds) || audioSeconds < 10 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
    const recent = this.rates.get(identity) ?? [];
    this.rates.delete(identity);
    this.rates.set(identity, [...recent.slice(-4), elapsedMs / audioSeconds]);
    if (this.rates.size > 8) {
      const oldest = this.rates.keys().next().value;
      if (oldest !== undefined) this.rates.delete(oldest);
    }
  }

  maxAudioSeconds(identity: string) {
    const recent = this.rates.get(identity);
    return recent && recent.length >= 3
      ? AUTOMATIC_RECOGNITION_MS / Math.max(...recent)
      : UNMEASURED_AUDIO_SECONDS;
  }

  permits(identity: string, audioSeconds: number): boolean {
    return audioSeconds <= this.maxAudioSeconds(identity);
  }
}
