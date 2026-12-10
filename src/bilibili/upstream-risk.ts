import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "../config.js";
import { credentialManager } from "../utils/credentials.js";
import { UpstreamRiskControlError, type UpstreamEndpointFamily } from "../utils/errors.js";

const FIRST_COOLDOWN_MS = 15_000;
const PROBE_COOLDOWN_MS = 30_000;
const RISK_WINDOW_MS = 60_000;

type State =
  | { kind: "closed"; failedAt: number }
  | { kind: "open"; until: number }
  | { kind: "half_open" };

export class UpstreamRiskGuard {
  private states = new Map<UpstreamEndpointFamily, State>();
  private revision: number | undefined;

  constructor(
    private readonly now: () => number,
    private readonly credentialRevision = () => 0,
  ) {}

  private currentRevision(): number {
    const revision = this.credentialRevision();
    if (revision !== this.revision) {
      this.revision = revision;
      this.states.clear();
    }
    return revision;
  }

  async run<T>(family: UpstreamEndpointFamily, operation: () => Promise<T>): Promise<T> {
    const revision = this.currentRevision();
    const state = this.states.get(family);
    const now = this.now();
    if (state?.kind === "half_open" || (state?.kind === "open" && state.until > now)) {
      const retryAfterSeconds = state.kind === "half_open"
        ? 1
        : Math.ceil((state.until - now) / 1000);
      throw new UpstreamRiskControlError(family, { kind: "cooldown", retryAfterSeconds });
    }

    const probe: State | undefined = state?.kind === "open" ? { kind: "half_open" } : undefined;
    if (probe) this.states.set(family, probe);
    try {
      const result = await operation();
      if (revision === this.currentRevision()) {
        const current = this.states.get(family);
        if (current === probe || current?.kind !== "half_open") this.states.delete(family);
      }
      return result;
    } catch (error) {
      if (revision === this.currentRevision()) this.recordFailure(family, probe, error);
      throw error;
    }
  }

  private recordFailure(family: UpstreamEndpointFamily, probe: State | undefined, error: unknown): void {
    const current = this.states.get(family);
    const risk = error instanceof UpstreamRiskControlError &&
      error.endpointFamily === family && error.causeKind !== "cooldown";
    const now = this.now();
    if (probe && current === probe) {
      this.states.set(family, { kind: "open", until: now + (risk ? PROBE_COOLDOWN_MS : 0) });
    } else if (!current || current.kind === "closed") {
      if (!risk) {
        this.states.delete(family);
      } else if (current && now - current.failedAt <= RISK_WINDOW_MS) {
        this.states.set(family, { kind: "open", until: now + FIRST_COOLDOWN_MS });
      } else {
        this.states.set(family, { kind: "closed", failedAt: now });
      }
    }
  }
}

export function endpointFamily(path: string): UpstreamEndpointFamily | undefined {
  if (path.startsWith("/x/web-interface/search/") || path.startsWith("/x/web-interface/wbi/search/")) return "search";
  if (path.startsWith("/x/v2/reply/")) return "comments";
  if (
    path.startsWith("/x/space/") || path.startsWith("/x/polymer/web-space/") ||
    path.startsWith("/x/series/") || path.startsWith("/x/polymer/web-dynamic/")
  ) return "creator_content";
  if (path.startsWith("/x/v3/fav/")) return "favorites";
  if (
    path === "/x/web-interface/view" || path === "/x/web-interface/wbi/view" ||
    path.startsWith("/x/player/")
  ) return "video";
  return undefined;
}

interface RiskOperation {
  family: UpstreamEndpointFamily;
  deadlineAt: number;
  refreshed: boolean;
}

const activeOperation = new AsyncLocalStorage<RiskOperation>();
const guard = new UpstreamRiskGuard(
  () => Date.now(),
  () => credentialManager.getCredentialScope().revision,
);

export function runWithUpstreamRisk<T>(
  family: UpstreamEndpointFamily,
  operation: (context: RiskOperation) => Promise<T>,
): Promise<T> {
  const active = activeOperation.getStore();
  if (active?.family === family) return operation(active);
  const context = { family, deadlineAt: Date.now() + config.requestTimeoutMs, refreshed: false };
  return guard.run(family, () => activeOperation.run(context, () => operation(context)));
}
