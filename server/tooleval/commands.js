/**
 * Programs sparkDash runs on a Spark for Tool Eval. Same approach as the model launchers
 * (llmlaunch/commands.js): the program is shipped base64-encoded so no quoting layer can
 * mangle it, and a benchmark run is DETACHED (setsid) with its output going to files under
 * ~/.cache/sparkdash/tooleval/<runId>/, so closing the browser or restarting sparkDash
 * never kills a long run, and the output can be re-attached later.
 *
 * Arguments reach the tool as a NUL-delimited, base64 list (argv, no shell). Secrets (API
 * key, header values) arrive on STDIN as `NAME=base64` lines and are exported only inside
 * the program, so they never appear on any command line.
 */

import { ARG_SPEC } from "./spec.js";

/** Same argv shape as collectors/windowsMetrics.powershellCommand: cmd.exe cannot rewrite EncodedCommand. */
function powershellCommand(script) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

export const TE_EXIT = "__TEEXIT__";
/** The exit marker for one program: `__TEEXIT__<nonce>:<code>`. The nonce is per run and only the wrapper knows it. */
export const exitToken = (nonce = "") => `${TE_EXIT}${nonce}:`;

/** Flags whose NEXT argument is a path on the Spark, where a leading "~/" means $HOME. */
const PATH_FLAGS = ["--json-file", ...ARG_SPEC.filter((s) => s.kind === "path" || s.name === "scenario-pack").map((s) => s.flag)];
const PATH_CASE = PATH_FLAGS.join("|");
/** bash: expand "~/" only for the argument right after a path flag (never in free text such as a system prompt). */
const EXPAND_HOME = `
for ((i=1;i<\${#ARGS[@]};i++)); do
  case "\${ARGS[$((i-1))]}" in ${PATH_CASE})
    case "\${ARGS[$i]}" in "~/"*) ARGS[$i]="$HOME/\${ARGS[$i]#\\~/}";; esac;;
  esac
done`;
export const RUN_ROOT = "$HOME/.cache/sparkdash/tooleval";
export const WORK_DIR = "$HOME/.local/share/sparkdash/tool-eval";
/** Where the tool is expected (uv tool install puts it in ~/.local/bin). */
const PATH_LINE = 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"';

export function runDirRef(runId) {
  return `~/.cache/sparkdash/tooleval/${runId}`;
}

function wrap(program) {
  const b64 = Buffer.from(program, "utf8").toString("base64");
  return `bash -c "$(printf %s '${b64}' | base64 -d)"`;
}

/**
 * Windows OpenSSH hands the remote command to cmd.exe, which mangles
 * `bash -c "$(printf %s ... | base64 -d)"` (quotes and `$()`). The same
 * PowerShell -EncodedCommand wrapping SparkDash already uses for Windows
 * metrics avoids cmd parsing entirely. The decoded script is written to a
 * temp file and run with `bash $path` so stdin stays available for secrets
 * (unlike `bash -s`, which would consume stdin for the program text).
 */
function wrapWindows(program) {
  const b64 = Buffer.from(program, "utf8").toString("base64");
  return powershellCommand(
    [
      "$ErrorActionPreference = 'Stop'",
      `$b64 = '${b64}'`,
      "$bytes = [Convert]::FromBase64String($b64)",
      "$script = [Text.Encoding]::UTF8.GetString($bytes)",
      '$script = $script -replace "`r`n", "`n"',
      'if (-not $script.EndsWith("`n")) { $script += "`n" }',
      "$dir = Join-Path $env:TEMP 'sparkdash-tooleval'",
      "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
      '$path = Join-Path $dir ("te-" + [guid]::NewGuid().ToString("N") + ".sh")',
      "$utf8 = New-Object System.Text.UTF8Encoding $false",
      "[System.IO.File]::WriteAllText($path, $script, $utf8)",
      "$exitCode = 1",
      "try {",
      "  $bash = (Get-Command bash -ErrorAction Stop).Source",
      "  & $bash $path",
      "  $exitCode = $LASTEXITCODE",
      "} finally {",
      "  Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue",
      "}",
      "exit $exitCode",
    ].join("\n")
  );
}

/** Linux: historical `bash -c "$(printf|base64 -d)"` wrap. Windows: PowerShell-encoded temp-file runner. */
export function encodeToolEvalProgram(program, platform) {
  return String(platform || "").toLowerCase() === "windows" ? wrapWindows(program) : wrap(program);
}


/** Secrets arrive as `NAME=base64(value)` lines on stdin; a blank line ends the block. */
const READ_SECRETS = `
while IFS= read -r line; do
  [ -z "$line" ] && break
  k=\${line%%=*}; v=\${line#*=}
  case "$k" in TOOL_EVAL_API_KEY|TOOL_EVAL_HEADERS) export "$k=$(printf %s "$v" | base64 -d)";; esac
done
`;

/** stdin payload for a program that starts with READ_SECRETS. */
export function secretsPayload(env) {
  const lines = Object.entries(env || {})
    .filter(([k]) => k === "TOOL_EVAL_API_KEY" || k === "TOOL_EVAL_HEADERS")
    .map(([k, v]) => `${k}=${Buffer.from(String(v), "utf8").toString("base64")}`);
  return `${lines.join("\n")}\n\n`;
}

const HELPERS = `
# A pid only counts while the run has not written its exit file and the process still looks like our wrapper
# (guards against a recycled pid being mistaken for, or signalled as, the run).
ours() { [ -r "/proc/$PID/cmdline" ] || return 0; tr '\\0' ' ' < "/proc/$PID/cmdline" 2>/dev/null | grep -qF -- "$X"; }
alive() { [ "$PID" != 0 ] || return 1; [ -f "$X" ] && return 1; { kill -0 "$PID" 2>/dev/null || kill -0 -- "-$PID" 2>/dev/null; } || return 1; ours; }
# Follow events (stderr JSONL) and output together; tail prints a "==> file <==" header whenever the source changes.
follow() {
  tail -n "$1" -F "$E" "$L" 2>/dev/null &
  T=$!
  while alive; do sleep 1; done
  sleep 1
  kill "$T" 2>/dev/null
  wait "$T" 2>/dev/null
}
`;

function dirs(runId) {
  return `
RD="${RUN_ROOT}/${runId}"; WD="${WORK_DIR}"
mkdir -p "$RD" "$WD" || exit 1
L="$RD/stdout.log"; E="$RD/events.jsonl"; R="$RD/result.json"; X="$RD/exit"; P="$RD/pid"
PID=$(cat "$P" 2>/dev/null || echo 0)
`;
}

/** Start a run (detached) and follow it. `argvB64` is the NUL-joined argument list, base64. */
export function buildRunProgram({ runId, argvB64, displayLine, nonce = "", platform } = {}) {
  const TX = exitToken(nonce);
  const displayB64 = Buffer.from(displayLine, "utf8").toString("base64");
  return encodeToolEvalProgram(`
${READ_SECRETS}
${PATH_LINE}
${dirs(runId)}
${HELPERS}
BIN=$(command -v tool-eval-bench) || { echo "[sparkdash] tool-eval-bench is not installed on this Spark. Use Set up on the Tool Eval page to install it."; echo "${TX}127"; exit 0; }
if [ "$PID" != 0 ] && alive; then echo "[sparkdash] this run is already running"; echo "${TX}-1"; exit 0; fi
mapfile -d '' -t ARGS < <(printf %s '${argvB64}' | base64 -d)
${EXPAND_HOME}
cd "$WD" || exit 1
rm -f "$X" "$R"; : > "$L"; : > "$E"
printf '[sparkdash] %s\\n' "$(printf %s '${displayB64}' | base64 -d)" >> "$L"
setsid bash -c 'X="$1"; P="$2"; shift 2; "$@"; echo $? > "$X"; rm -f "$P"' _ "$X" "$P" "$BIN" "\${ARGS[@]}" >> "$L" 2>> "$E" < /dev/null &
PID=$!
echo "$PID" > "$P"
follow "+1"
echo "${TX}$(cat "$X" 2>/dev/null || echo -1)"
`, platform);
}

/** Re-open the output of a run that is running (or finished). */
export function buildAttachProgram({ runId, nonce = "", platform } = {}) {
  const TX = exitToken(nonce);
  return encodeToolEvalProgram(`
${dirs(runId)}
${HELPERS}
[ -f "$L" ] || { echo "[sparkdash] no output was recorded for this run on the Spark"; echo "${TX}-1"; exit 0; }
if [ "$PID" != 0 ] && alive; then follow "+1"; else tail -n +1 "$E" "$L" 2>/dev/null; fi
echo "${TX}$(cat "$X" 2>/dev/null || echo -1)"
`, platform);
}

/** Ask a running benchmark to stop: TERM its process group, KILL after a grace period. */
export function buildStopProgram({ runId, platform } = {}) {
  return encodeToolEvalProgram(`
RD="${RUN_ROOT}/${runId}"; X="$RD/exit"; P="$RD/pid"
${HELPERS}
# A run that was only just started may not have written its pid yet: give it a moment before concluding "not running".
for i in 1 2 3 4 5 6 7 8 9 10; do [ -f "$P" ] || [ -f "$X" ] && break; sleep 0.5; done
PID=$(cat "$P" 2>/dev/null || echo 0)
if [ "$PID" = 0 ] || ! alive; then echo "not running"; exit 0; fi
kill -TERM -- "-$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null
for i in 1 2 3 4 5 6 7 8; do alive || break; sleep 1; done
if alive; then kill -KILL -- "-$PID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null; echo "killed"; else echo "stopped"; fi
`, platform);
}

/** One-shot (non-detached) tool call with argv from the same encoding, e.g. --probe / --dry-run / --version. */
export function buildOnceProgram({ argvB64, wantStdin = false, nonce = "", platform } = {}) {
  const TX = exitToken(nonce);
  return encodeToolEvalProgram(`
${wantStdin ? READ_SECRETS : ""}
${PATH_LINE}
BIN=$(command -v tool-eval-bench) || { echo "tool-eval-bench is not installed"; echo "${TX}127"; exit 0; }
mapfile -d '' -t ARGS < <(printf %s '${argvB64}' | base64 -d)
${EXPAND_HOME}
mkdir -p "${WORK_DIR}" && cd "${WORK_DIR}" || exit 1
timeout 90 "$BIN" "\${ARGS[@]}" 2>&1 < /dev/null
echo "${TX}$?"
`, platform);
}

/** Is the tool installed, which version, and what could install it? Key=value lines. */
export function buildStatusProgram({ platform } = {}) {
  return encodeToolEvalProgram(`
${PATH_LINE}
BIN=$(command -v tool-eval-bench); echo "BIN=\${BIN:-}"
if [ -n "$BIN" ]; then
  echo "VERSION=$(timeout 20 "$BIN" --version 2>&1 | head -n 1)"
  TOOL_PY=""
  REAL_BIN=$(realpath "$BIN" 2>/dev/null || readlink -f "$BIN" 2>/dev/null || printf '%s' "$BIN")
  BIN_DIR=$(dirname "$REAL_BIN")
  for cand in "$BIN_DIR/python3" "$BIN_DIR/python" "$BIN_DIR/python.exe"; do
    if [ -x "$cand" ]; then TOOL_PY="$cand"; break; fi
  done
  if [ -z "$TOOL_PY" ]; then
    SHEBANG=$(head -n 1 "$BIN" 2>/dev/null || true)
    case "$SHEBANG" in '#!'*)
      CAND=\${SHEBANG#\\#!}
      CAND=\${CAND# }
      CAND=\${CAND%% *}
      case "$CAND" in */python*|*python*.exe) [ -x "$CAND" ] && TOOL_PY="$CAND" ;; esac
    ;; esac
  fi
  if [ -n "$TOOL_PY" ]; then
    "$TOOL_PY" - <<'PY' 2>/dev/null || true
import importlib.metadata, json, subprocess, urllib.parse
try:
    d = importlib.metadata.distribution("tool-eval-bench")
    raw = d.read_text("direct_url.json")
    if raw:
        info = json.loads(raw)
        cid = (info.get("vcs_info") or {}).get("commit_id")
        if cid:
            print("COMMIT=" + str(cid))
        elif isinstance(info.get("url"), str) and info["url"].startswith("file://"):
            p = urllib.parse.unquote(urllib.parse.urlparse(info["url"]).path)
            out = subprocess.check_output(["git", "-C", p, "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
            if out:
                print("COMMIT=" + out)
except Exception:
    pass
PY
  fi
fi
echo "UV=$(command -v uv || true)"
echo "PYTHON=$(command -v python3 || true)"
if command -v python3 >/dev/null 2>&1; then echo "PYTHON_VERSION=$(python3 --version 2>&1)"; fi
echo "WORKDIR=${WORK_DIR}"
`, platform);
}

/** The latest commit of the tool's default branch on GitHub, read from the Spark (it has the internet access the install needs). */
export function buildUpdateCheckProgram({ platform } = {}) {
  return encodeToolEvalProgram(`
if command -v python3 >/dev/null 2>&1; then
python3 - <<'PY'
import json, urllib.request
req = urllib.request.Request(
    "https://api.github.com/repos/SeraphimSerapis/tool-eval-bench/commits/HEAD",
    headers={"User-Agent": "sparkdash", "Accept": "application/vnd.github+json"},
)
try:
    with urllib.request.urlopen(req, timeout=15) as r:
        d = json.load(r)
    print("LATEST=" + str(d.get("sha", "")))
    print("LATEST_DATE=" + str(((d.get("commit") or {}).get("committer") or {}).get("date", "")))
except Exception as e:
    print("ERROR=" + str(e)[:200])
PY
else
  echo "ERROR=python3 is not installed on this Spark"
fi
`, platform);
}

export const INSTALL_SOURCE = "git+https://github.com/SeraphimSerapis/tool-eval-bench.git";
export const ALLOWED_EXTRAS = ["perf", "hf"];

/** The install / upgrade command line, shown to the user before they confirm. */
export function installCommandLine({ extras = [], upgrade = false } = {}) {
  const ex = extras.filter((e) => ALLOWED_EXTRAS.includes(e));
  const target = ex.length ? `tool-eval-bench[${ex.join(",")}] @ ${INSTALL_SOURCE}` : INSTALL_SOURCE;
  const reinstall = `uv tool install --force "${target}"`;
  // `uv tool upgrade` only knows tools that uv itself installed; a copy put there by pip/pipx makes it
  // fail with "is not installed". In that case fall back to a reinstall from GitHub, which takes over.
  return upgrade ? `uv tool upgrade tool-eval-bench || ${reinstall}` : reinstall;
}

export function buildInstallProgram({ extras = [], upgrade = false, nonce = "", platform } = {}) {
  const TX = exitToken(nonce);
  const cmd = installCommandLine({ extras, upgrade });
  return encodeToolEvalProgram(`
${PATH_LINE}
command -v uv >/dev/null 2>&1 || { echo "[sparkdash] uv is not installed on this Spark."; echo "[sparkdash] Install it first (https://docs.astral.sh/uv/), then retry."; echo "${TX}127"; exit 0; }
echo "[sparkdash] $ ${cmd.replace(/"/g, '\\"')}"
{ ${cmd}; } 2>&1 < /dev/null
echo "${TX}$?"
`, platform);
}

/** Print the result file (size-guarded) so the server can read it. */
export function buildReadResultProgram({ runId, maxBytes = 30 * 1024 * 1024, platform } = {}) {
  return encodeToolEvalProgram(`
R="${RUN_ROOT}/${runId}/result.json"
[ -f "$R" ] || { echo "__NORESULT__"; exit 0; }
SZ=$(wc -c < "$R")
[ "$SZ" -le ${maxBytes} ] || { echo "__TOOBIG__$SZ"; exit 0; }
cat "$R"
`, platform);
}

export function buildDeleteRunProgram({ runId, platform } = {}) {
  return encodeToolEvalProgram(`rm -rf "${RUN_ROOT}/${runId}"; echo ok`, platform);
}

/** Read-only status. An unpublished PID and no exit marker do not prove a run ended. */
export function buildCheckProgram({ runId, platform } = {}) {
  return encodeToolEvalProgram(`
RD="${RUN_ROOT}/${runId}"; X="$RD/exit"; P="$RD/pid"
PID=$(cat "$P" 2>/dev/null || echo 0)
${HELPERS}
if [[ "$PID" =~ ^[1-9][0-9]*$ ]] && alive; then
  echo ALIVE
elif [ -f "$X" ]; then
  echo "EXIT=$(cat "$X")"
elif [[ "$PID" =~ ^[1-9][0-9]*$ ]]; then
  echo EXIT=-1
elif [ ! -d "$RD" ]; then
  echo GONE
else
  echo UNKNOWN
fi
`, platform);
}
