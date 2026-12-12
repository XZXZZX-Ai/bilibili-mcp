# 06: Connect a trusted local transcription service

**What to build:** Allow an advanced user to configure a local OpenAI-compatible service and obtain a transcript with truthful source and precision.

**Blocked by:** 02

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 7, 15, 17

- [ ] Local setup explains trust and onward forwarding. No MCP endpoint or key overrides. A read-only local readiness check never probes the network.
- [ ] Accept only explicitly configured loopback destinations. Test IPv4, IPv6, localhost resolution, off-host redirects, proxy escape, userinfo, LAN and cloud rejection. Never forward Bilibili credentials or media URLs.
- [ ] Use a service double to cover /v1/audio/transcriptions success, text-only output, malformed times, oversize data, timeout and cancellation. Verify no sensitive diagnostics or hidden external fallback.
- [ ] Disconnect without changing the service. Verify changed endpoint identity partitions cached evidence and untrusted response text cannot change local settings.
