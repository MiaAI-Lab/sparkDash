# oh-my-pi occupancy extension

Optional. It lets a sparkDash occupancy helper list your `oh-my-pi` (`omp`)
sessions on the LLM card whose endpoint they are calling. Without it, `omp`
sessions do not appear.

The extension writes one small metadata file per `omp` process under
`$XDG_RUNTIME_DIR/omp-sparkdash-occupancy/` (mode `0700`, files `0600`). The
file holds the session id, project folder name, state, the request destination
(provider, model and base URL) and timestamps. It holds the folder name only,
never the absolute path. It never holds prompts, responses, tool output or
credentials.

## Install

Copy this folder into your `omp` extensions directory:

```bash
mkdir -p ~/.omp/agent/extensions
cp -r agents/omp ~/.omp/agent/extensions/sparkdash-occupancy
```

Then restart `omp`, or run `/reload`. To try it without installing:

```bash
omp --extension ./agents/omp
```

## How placement works

A session appears on a card only when the request it is making goes to that
card's endpoint: the base URL's host and port must be the Spark and LLM port the
card monitors, and the model must be the model that card reports. A session
using a cloud model, or a local endpoint sparkDash does not monitor, stays off
the cards. Folder names and model names alone are not used. A `localhost`
destination means the machine the helper runs on, so a session on one Spark
never lands on another Spark's card.

The helper reads the files; the dashboard never reads them directly. A file
left behind by a crashed `omp` process stops counting after two minutes.

## Requirements

- A POSIX host with `$XDG_RUNTIME_DIR` (or `/run/user/<uid>`).
- The occupancy helper running on the same host with `omp` in
  `OCCUPANCY_ADAPTERS`.
