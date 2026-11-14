# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch. Older
releases do not receive backported fixes.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report vulnerabilities privately via
[GitHub Security Advisories](https://github.com/BulletproofSoftwareAI/bulletproof-agent-economics/security/advisories/new)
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

**Closed on 2026-11-14.** The risk was accepted on 2026-11-05 and closed by moving the
root devDependency `vitest` from 3.2.7 to 4.1.12. `@vitest/mocker` is 4.1.12 and tinypool
is no longer in `package-lock.json` (vitest 4 does not use it). No accepted dev-only risk
is open.

What was accepted: on 2026-11-05 `npm audit --package-lock-only` at the repository root
reported three advisories in the test runner, all in dev dependencies
(`npm audit --omit=dev` was 0):

| Package (locked) | Advisories | Severity | Fixed in |
|---|---|---|---|
| tinypool 1.1.1 (via vitest 3.2.7) | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr (prototype-pollution gadget to RCE in worker / `run()` options) | critical | tinypool 2.1.2; vitest 4.x no longer uses tinypool |
| @vitest/mocker 3.2.7 | GHSA-82fw-gwwq-j7x9 (path traversal / arbitrary file read via redirect mock), GHSA-qxg6-89mg-rqv8 (code injection via unauthenticated manual mock registration) | moderate | @vitest/mocker 4.1.12 |
| vitest 3.2.7 | depends on the two above | — | vitest 4.1.12 |

Every fix is a vitest semver-major (3 → 4 or 5). Tried on 2026-11-05 with vitest 4.1.12
(published 2026-10-15, the lowest fixing release older than 14 days): `npx tsc --noEmit`
passes, but the CI test command fails before any test runs (`Unknown option
--poolOptions`: vitest 4 removed `poolOptions`), and with the vitest 4 equivalent flags
(`--maxWorkers=1 --isolate=false`) 13 tests fail. The upgrade was therefore not taken in
1.1.4.

Why the risk was accepted until then: vitest, @vitest/mocker and tinypool are not in the
runtime image (`npm ci --omit=dev`) or the runtime SBOM. They run only when a developer or
CI runs the test suite against this repository's own test files; the advisories need an
attacker to control test options, mock registrations or the files a test redirects to.
The acceptance was set to expire on 2026-11-16.

How it was closed: the 2026-11-05 trial ran with `--isolate=false`. The CI test command
is now `npx vitest run --pool=forks --maxWorkers=1 --dangerouslyIgnoreUnhandledErrors`,
which keeps the run to one fork at a time and leaves file isolation on. With it the suite
passes on vitest 4.1.12 with the same totals as on vitest 3.2.7 (333 passed, 7 skipped),
and no test file was changed.
