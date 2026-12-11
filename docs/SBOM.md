# Software Bill of Materials — bulletproof-agent-economics

**Release: 1.1.8** (`package.json` version). Regenerated 2026-12-11 with npm 11.20.0 for the 1.1.8 runtime dependency updates (Express 5 and others, below): 82 components (1.1.5 to 1.1.7 listed 81; 1.1.0 to 1.1.4 listed 84). `uuid` 14.0.3 ships but is not among the 82; see the note under "Direct runtime dependencies".

A machine-readable CycloneDX 1.5 SBOM is committed at
[`agent-economics.cyclonedx.json`](agent-economics.cyclonedx.json), generated
with npm's built-in `npm sbom`:

```bash
npm ci
npm sbom --sbom-format cyclonedx --omit dev \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);b.metadata.component.name=require("./package.json").name;process.stdout.write(JSON.stringify(b,null,2)+"\n")})' \
  > docs/agent-economics.cyclonedx.json
```

`npm sbom` names the root component after the checkout directory; the `node`
step sets it to the package name (`agent-economics`) so the file is the same
whatever the clone is called. The root `bom-ref` and `purl`
(`pkg:npm/agent-economics@1.1.8`) come from `package.json` either way.

## Summary

- **Runtime components (production, `--omit dev`): 82**
- **License distribution:**

| License | Count |
|---------|-------|
| MIT | 74 |
| ISC | 4 |
| Apache-2.0 | 2 |
| BSD-3-Clause | 1 |
| MIT-0 | 1 |

All runtime dependencies use permissive OSI-approved licenses (MIT / ISC /
Apache-2.0 / BSD-3-Clause / MIT-0). No copyleft licenses are present.

## Direct runtime dependencies

| Package | Version | License |
|---------|---------|---------|
| `cors` | 2.8.6 | MIT |
| `express` | 5.3.0 | MIT |
| `express-rate-limit` | 8.7.5 | MIT |
| `helmet` | 8.3.0 | MIT |
| `ioredis` | 6.1.0 | MIT |
| `jsonwebtoken` | 9.0.3 | MIT |
| `nodemailer` | 10.6.1 | MIT-0 |
| `pg` | 8.23.1 | MIT |
| `uuid` | 14.0.3 | MIT |
| `ws` | 8.23.1 | MIT |
| `zod` | 4.6.7 | MIT |

> 1.1.0 removed `better-sqlite3` (the SQLite audit bus was replaced by the
> HTTP audit forwarder) and added `express-rate-limit`. `nodemailer` (9 → 10)
> and `zod` (3 → 4) were upgraded, and `express`'s transitive `proxy-addr`
> (2.0.8), `body-parser` (1.20.9) and `qs` (6.17.0) were refreshed, to clear
> every `npm audit --omit=dev` advisory: the release ships with 0 known
> vulnerabilities in runtime dependencies (audit run 2026-10-29).
>
> 1.1.5 updates `helmet` (8.1.0 → 8.3.0), `ioredis` (5.10.1 → 6.0.0) and `uuid`
> (14.0.1 → 14.0.3). `ioredis` 6 no longer depends on `lodash.defaults`,
> `lodash.isarguments` or `redis-parser`, which leave the tree; its
> `@ioredis/commands` moves 1.5.1 → 2.0.0 and it pins `cluster-key-slot` to
> 1.1.1 (was 1.1.2). `npm audit --omit=dev` still reports 0 vulnerabilities
> (audit run 2026-11-10).
>
> 1.1.6 updates `nodemailer` (10.2.1 → 10.4.0); no other runtime component changes.
> `npm audit --omit=dev` still reports 0 vulnerabilities (audit run 2026-11-14).
>
> 1.1.7 changes no runtime component (`vitest` and `tsx` are dev-only).
> `npm audit --omit=dev` still reports 0 vulnerabilities, at the root and in `src/dashboard`
> (audit run 2026-11-28).
>
> 1.1.8 updates `express` (4.22.1 → 5.3.0), `express-rate-limit` (8.6.0 → 8.7.5),
> `ioredis` (6.0.0 → 6.1.0), `nodemailer` (10.4.0 → 10.6.1), `pg` (8.22.0 → 8.23.1) and `ws`
> (8.21.1 → 8.23.1). Express 5 replaces most of Express 4's transitive set (`router`,
> `path-to-regexp` 8, `send` 1, `serve-static` 2, `type-is` 2 and others); `array-flatten`,
> `utils-merge`, `cookie-signature` 1.0, `mime` 1 and `cluster-key-slot` 1.1.1 leave the list.
> `npm audit --omit=dev` still reports 0 vulnerabilities, at the root and in `src/dashboard`
> (audit run 2026-12-11).
>
> **`uuid` 14.0.3 is a runtime dependency that the 1.1.8 JSON does not list.** The dev-only
> `@types/uuid` 11 (a stub that depends on `uuid`) makes `npm sbom --omit dev` drop it, although
> `npm ls uuid --omit dev` shows it and `npm ci --omit=dev` (the image build) installs it.

## Dev dependencies (not shipped)

Build/test-only tooling — TypeScript, `tsx`, `vitest`, `supertest`, and the
`@types/*` packages — is excluded from the SBOM above (`--omit dev`) because it
is not present in the runtime image. The dashboard (`src/dashboard/`) has its own
`package.json` with Vite/React build tooling; only the **built static assets**
ship in the dashboard image, not its `node_modules`.

## Base images

| Image | Base | Notes |
|-------|------|-------|
| API / migrations | `node:26-alpine` (Node 26, digest-pinned) | Runs as non-root `node`. No native build toolchain. `apk upgrade` at build; the bundled npm, npx, corepack and yarn are removed from the runtime stage. |
| Dashboard | `nginxinc/nginx-unprivileged:alpine` (digest-pinned) | Runs as non-root `nginx` (UID 101), listens on 8080. `apk upgrade` at build. |

Image scan results for this release: [SECURITY-ACCEPTED-RISK.md](SECURITY-ACCEPTED-RISK.md).

## Runtime prerequisites (not npm packages)

- **PostgreSQL** — authoritative ledger.
- **Redis** — live counters + pub/sub.
- Optional: Event Router (best-effort, non-blocking). `QDRANT_URL` and `OLLAMA_URL` are read
  only by unused cache code; no request path needs Qdrant or Ollama.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
