# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch. Older
releases do not receive backported fixes.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report vulnerabilities privately via
[GitHub Security Advisories](https://github.com/bulletproofsoftware-ai/bulletproof-agent-economics/security/advisories/new)
("Report a vulnerability" on the repository's Security tab).

Include where possible:

1. **Affected component** — file, module, or endpoint
2. **Vulnerability class** — e.g. injection, SSRF, auth bypass, information disclosure
3. **Impact** — what an attacker can achieve
4. **Reproduction steps** — a minimal proof of concept
5. **Affected version** — git SHA or release tag

## Response Expectations

| Phase | Target |
|-------|--------|
| Acknowledgement | 3 business days |
| Triage and severity assignment | 7 days |
| Fix for critical/high issues | 30 days from triage |
| Coordinated disclosure | after a fix is available |

We support coordinated vulnerability disclosure and will credit reporters in
release notes unless anonymity is requested. We will not pursue legal action
against researchers acting in good faith under this policy.

## Scope Notes

- Vulnerabilities in third-party dependencies with an existing public CVE are
  tracked through the normal dependency-update workflow.
- Findings that require physical access to the host are out of scope.

## Accepted dev-only risk (2026-11-05)

`npm audit --package-lock-only` at the repository root reports three advisories in the
test runner, all in dev dependencies (`npm audit --omit=dev` is 0):

| Package (locked) | Advisories | Severity | Fixed in |
|---|---|---|---|
| tinypool 1.1.1 (via vitest 3.2.7) | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr (prototype-pollution gadget to RCE in worker / `run()` options) | critical | tinypool 2.1.2; vitest 4.x no longer uses tinypool |
| @vitest/mocker 3.2.7 | GHSA-82fw-gwwq-j7x9 (path traversal / arbitrary file read via redirect mock), GHSA-qxg6-89mg-rqv8 (code injection via unauthenticated manual mock registration) | moderate | @vitest/mocker 4.1.12 |
| vitest 3.2.7 | depends on the two above | — | vitest 4.1.12 |

Every fix is a vitest semver-major (3 → 4 or 5). Tried on 2026-11-05 with vitest 4.1.12
(published 2026-10-15, the lowest fixing release older than 14 days): `npx tsc --noEmit`
passes, but the CI test command fails before any test runs (`Unknown option
--poolOptions`: vitest 4 removed `poolOptions`), and with the vitest 4 equivalent flags
(`--maxWorkers=1 --isolate=false`) 13 tests fail. The upgrade therefore needs test and CI
changes and is not taken in 1.1.4. The same port is needed for every vitest 4 or 5 release,
including 5.0.3 (2026-09-30) and 5.0.5 (2026-10-15), which are already older than 14 days.

Why the risk is accepted for now: vitest, @vitest/mocker and tinypool are not in the
runtime image (`npm ci --omit=dev`) or the runtime SBOM. They run only when a developer or
CI runs the test suite against this repository's own test files; the advisories need an
attacker to control test options, mock registrations or the files a test redirects to.
This acceptance expires on 2026-11-16: by then the suite is ported to vitest 4 or later,
or the risk is reviewed again and this section updated.
