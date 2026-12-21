# ADR 0009: Scope standard Fake-IP compatibility to Bilibili HTTPS media and share links

Status: Accepted 2026-12-21.

## Context

The short-link feature in #94 exposed the same Fake-IP DNS behavior previously observed in ASR audio downloads. The current FlClash configuration returns a standard Fake-IP for `b23.tv`; requiring a new rule for each product capability raises setup friction. Users want these reads to work automatically.

## Decision

Allow standard IPv4 Fake-IP mappings by default only in the pinned HTTPS transport after validating an exact `b23.tv` share-link origin or an approved `bilivideo.com`/`bilivideo.cn` media origin. Accept only a bounded, exclusively standard `198.18.0.0/15` IPv4 answer set. Continue rejecting mixed Fake-IP answers, malformed answers, private and other non-public addresses. All non-standard ranges remain subject to the existing public-IP classifier; custom mappings that overlap ordinary public addresses cannot be identified from the address alone. Keep the generic public-IP classifier and strict resolution policy unchanged.

Pin the selected mapping for a fresh connection, require certificate and hostname verification, omit login and proxy credentials, and independently validate every redirect. The local proxy is trusted to route the mapping, so destination public-IP verification is no longer independent in this limited case. Protocol, host, port, response size, request count, timeout and cancellation bounds remain mandatory. Ordinary public-IP connections keep their existing behavior.

When the selected Fake-IP connection reports an establishment error, retain the user-actionable `ASR_FAKE_IP_DNS` diagnosis for all-failed ASR candidates and add `SHORT_LINK_FAKE_IP_DNS` for share links. Deadline expiration still reports the existing timeout or audio-unavailable error; lack of response alone does not establish the cause. Recommend the exact domain-specific `fake-ip-filter` rules or a user-selected alternative. Never edit proxy settings or use public DNS to circumvent the user's resolver policy as product behavior.

## Consequences

The default works without additional proxy configuration where the local proxy correctly handles the mapping. Failures cannot be interpreted as proof that an arbitrary special-use address is safe. This exception requires isolated negative controls and a real FlClash acceptance on both paths before publication. Existing configurations with real-IP exceptions remain supported.
