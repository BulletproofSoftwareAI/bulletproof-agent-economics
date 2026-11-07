# Software Bill of Materials — bulletproof-agent-economics

**Release: 1.1.4** (`package.json` version). Regenerated 2026-11-05; 1.1.1 to 1.1.4 change no runtime dependency (1.1.4 changes only the dashboard's dev/build lock), so the 84 components are the same as 1.1.0's.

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
(`pkg:npm/agent-economics@1.1.4`) come from `package.json` either way.

## Summary

- **Runtime components (production, `--omit dev`): 84**
- **License distribution:**

| License | Count |
|---------|-------|
| MIT | 75 |
| ISC | 4 |
| Apache-2.0 | 3 |
| BSD-3-Clause | 1 |
| MIT-0 | 1 |

All runtime dependencies use permissive OSI-approved licenses (MIT / ISC /
Apache-2.0 / BSD-3-Clause / MIT-0). No copyleft licenses are present.

## Direct runtime dependencies

| Package | Version | License |
|---------|---------|---------|
| `cors` | 2.8.6 | MIT |
| `express` | 4.22.1 | MIT |
| `express-rate-limit` | 8.6.0 | MIT |
| `helmet` | 8.1.0 | MIT |
| `ioredis` | 5.10.1 | MIT |
| `jsonwebtoken` | 9.0.3 | MIT |
| `nodemailer` | 10.2.1 | MIT-0 |
| `pg` | 8.22.0 | MIT |
| `uuid` | 14.0.1 | MIT |
| `ws` | 8.21.1 | MIT |
| `zod` | 4.6.7 | MIT |

> 1.1.0 removed `better-sqlite3` (the SQLite audit bus was replaced by the
> HTTP audit forwarder) and added `express-rate-limit`. `nodemailer` (9 → 10)
> and `zod` (3 → 4) were upgraded, and `express`'s transitive `proxy-addr`
> (2.0.8), `body-parser` (1.20.9) and `qs` (6.17.0) were refreshed, to clear
> every `npm audit --omit=dev` advisory: the release ships with 0 known
> vulnerabilities in runtime dependencies (audit run 2026-10-29).

## Dev dependencies (not shipped)

Build/test-only tooling — TypeScript, `tsx`, `vitest`, `supertest`, and the
`@types/*` packages — is excluded from the SBOM above (`--omit dev`) because it
is not present in the runtime image. The dashboard (`src/dashboard/`) has its own
`package.json` with Vite/React build tooling; only the **built static assets**
ship in the dashboard image, not its `node_modules`.

## Base images

| Image | Base | Notes |
|-------|------|-------|
| API / migrations | `node:22-alpine` (Node 22 LTS, digest-pinned) | Runs as non-root `node`. No native build toolchain. `apk upgrade` at build; the bundled npm, npx, corepack and yarn are removed from the runtime stage. |
| Dashboard | `nginxinc/nginx-unprivileged:alpine` (digest-pinned) | Runs as non-root `nginx` (UID 101), listens on 8080. `apk upgrade` at build. |

Image scan results for this release: [SECURITY-ACCEPTED-RISK.md](SECURITY-ACCEPTED-RISK.md).

## Runtime prerequisites (not npm packages)

- **PostgreSQL** — authoritative ledger.
- **Redis** — live counters + pub/sub.
- Optional: Event Router (best-effort, non-blocking). `QDRANT_URL` and `OLLAMA_URL` are read
  only by unused cache code; no request path needs Qdrant or Ollama.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
