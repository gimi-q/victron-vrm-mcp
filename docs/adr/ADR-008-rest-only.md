# ADR-008: REST only in v1; MQTT on the roadmap

- Status: Accepted, 2026-12-07

## Context

Victron exposes data through the VRM REST API (v2), the VRM Reports API, an MQTT broker (VRM cloud and the local GX device) and Modbus TCP on the GX device. MQTT is the best path for real-time values and control, but it needs a long-lived stateful client, the user's email, a CA certificate, and handling of reconnect loops reported by the community (r2 research). Our HTTP transport is stateless by design (ADR-001).

## Decision

v1 uses only the VRM v2 REST API (`https://vrmapi.victronenergy.com/v2`) and the VRM Reports API (`https://vrm-reports-api.victronenergy.com`). Both hosts are pinned in `src/vrm/http.ts`. MQTT (real-time and control) is a roadmap item with its own ADR and threat model. Modbus TCP is out of scope (LAN-only, low level).

## Consequences

- "Live" values are as fresh as VRM's cloud data (typically minutes). Results carry `meta.asOf`, and composite tools flag stale readings.
- The rate limit of the REST API (200-request rolling window, one slot freed every 0.33 s) bounds fleet operations; `src/vrm/limiter.ts` models it.
