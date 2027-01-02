# Accepted security risk — container images — bulletproof-agent-economics

Generated 2027-01-01 from `trivy image --severity HIGH,CRITICAL` (Trivy 0.69.1) on the
three images built from the 2.0.0 source before publishing, one run per image and platform (linux/amd64 and linux/arm64, each built with
`--no-cache --pull`), merged here. Release 2.0.0. The results for 1.1.0 (2026-10-29), 1.1.7 (2026-11-28),
1.1.8 (2026-12-11), 1.2.0 (2026-12-29) and 1.2.1 (2026-12-31) were the same. The release workflow's own trivy scan of the amd64 image gates every release as well.

These tables list HIGH/CRITICAL findings in **base operating-system packages for which the distribution has
published no fixed version**. They cannot be removed by upgrading. They are accepted until a fix ships;
rebuilding the image picks the fix up automatically (each Dockerfile runs `apk upgrade --no-cache` at build
time). Any vulnerability that HAS a fix, and any vulnerability in an application (language) dependency, blocks
a release instead and is never listed here.

**Result for 2.0.0: nothing is accepted and nothing blocks.** All three images scan with 0 HIGH and
0 CRITICAL findings on both platforms.

| Image | Build | Base OS (as reported by Trivy) | Accepted (amd64 / arm64) | Blockers |
|---|---|---|---|---|
| api | `docker build --target api .` | alpine 3.25.1 | **0** / **0** (CRITICAL 0, HIGH 0) | 0 |
| migrations | `docker build --target migrations .` | alpine 3.25.1 | **0** / **0** (CRITICAL 0, HIGH 0) | 0 |
| dashboard | `docker build src/dashboard` | alpine 3.24.2 (base layer; `apk upgrade` raises `/etc/alpine-release`) | **0** / **0** (CRITICAL 0, HIGH 0) | 0 |

## What changed to get here

- **api, migrations:** the npm CLI bundled with `node:22-alpine` carried 11 HIGH findings in its own
  dependencies (brace-expansion, http-cache-semantics, ip-address, pacote, picomatch, sigstore). The runtime
  never runs npm, so the runtime stage deletes npm, npx, corepack and yarn; dependencies are installed in a
  build stage and only `node_modules` is copied.
- **dashboard:** the `nginxinc/nginx-unprivileged:alpine` digest is bumped, and the runtime stage runs
  `apk upgrade --no-cache`, which upgrades curl/libcurl 8.23.0 and brotli-libs 1.2.1 (fixable HIGH in the
  base image).

## Re-generate

```bash
docker build --target api -t agent-economics-api .
docker build --target migrations -t agent-economics-migrate .
docker build -t agent-economics-dashboard src/dashboard
trivy image --severity HIGH,CRITICAL agent-economics-api   # repeat per image
```

The release rule (`image-risk.py`, the release tooling, not shipped in this repo) applies to that Trivy output:
a finding with a `Fixed Version`, or any finding in a language package (npm), blocks the release; an OS-package
finding with no fixed version is accepted and listed below, per image:

| Image | Severity | Package | Installed | CVE |
|---|---|---|---|---|
