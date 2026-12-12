# Prime Agent 0.10.5 fixtures

Captured on Atlas on 24 Nov 2026 WIB from Prime Agent 0.10.5 (`~/.local/bin/prime-agent`), then
redacted. Shapes are unchanged; only values that must never leave the host are gone.

`list-0.10.5.json` is the plain `prime-agent list --json` shape (daemon-hosted sessions only). Removed
before committing: `firstMessage`, `sessionName`, `sessionFile`, `usage`, `workerPid`, and the absolute
`cwd`. Each `cwd` is the project folder name only, because that is all a row may carry. The listing has
no base URL; `models.json` is where Prime keeps it.

`models.json` is a minimal configuration with `spark-tf` and one cloud provider, enough to test base URL
resolution. `apiKey` is a literal placeholder, never a real key.

`primeFixtures.test.js` fails if either file grows prompt text, usage, costs, an absolute path or a
long value again.
