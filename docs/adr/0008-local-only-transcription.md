# Keep Wave 3 transcription on the user's machine

Accepted 2026-12-12. Supersedes the endpoint policy in [ADR 0005](0005-chinese-first-open-asr-providers.md).

Sending Bilibili audio to a separate transcription operator would give that operator access to the video's content. Wave 3 excludes off-machine transcription APIs, including cloud and LAN services, even with user-supplied credentials or explicit opt-in.

Users can reuse compatible local models or explicitly configure a local transcription service through local setup. Connections must stay on loopback, including any redirects. MCP tools cannot configure the service or change its address.

A loopback address establishes where the client connects. The service itself could forward audio elsewhere. Setup must explain that users need to trust the service to process audio locally. A service that forwards audio off the machine falls outside this decision.
