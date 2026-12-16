# Isolated paid-function packaging

Run `node --test scripts/paid-packaging/verify.test.mjs`, then
`node scripts/paid-packaging/verify.mjs --bundle` with Deno 2.9.7.

Each of the 21 release functions is copied into a separate temporary package
containing only its own directory and `_shared`. Relative imports/re-exports,
including transitive imports, must stay inside those two directories. Deno then
builds a real bundle from that isolated package. It does not execute the handler,
contact business providers, or change deployment configuration. External package
resolution uses Deno's global cache; `--node-modules-dir=none --no-lock` prevents
local npm/SDK mutation. Bundle verification does not claim standalone TypeScript
checking of all legacy entrypoints.

The old projection paths remain compatibility re-exports. Implementations live
only in `_shared`; business logic, SQL and the closed GetCourse gate are unchanged.
