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

import zlib from "node:zlib";
import { ARG_SPEC } from "./spec.js";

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

/**
 * Windows Git Bash does not always inherit the Windows user PATH, and its
 * HOME can differ from the Windows profile where uv installs (uv.exe). Add
 * both, including the winget Links shim directory, and ask Windows' own
 * `where.exe` for anything else already on the user PATH.
 */
const WINDOWS_PATH_LINE = `
sparkdash_add_path() {
  [ -n "$1" ] && [ -d "$1" ] || return 0
  case ":$PATH:" in *":$1:"*) ;; *) PATH="$1:$PATH" ;; esac
}
sparkdash_win_dir() {
  [ -n "$1" ] || return 0
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -u "$1" 2>/dev/null || printf '%s' "$1"
  else
    printf '%s' "$1"
  fi
}
sparkdash_add_path "$HOME/.local/bin"
sparkdash_add_path "$HOME/.cargo/bin"
sparkdash_add_path "/usr/local/bin"
if [ -n "$USERPROFILE" ]; then
  SPARKDASH_PROFILE=$(sparkdash_win_dir "$USERPROFILE")
  sparkdash_add_path "$SPARKDASH_PROFILE/.local/bin"
  sparkdash_add_path "$SPARKDASH_PROFILE/.cargo/bin"
  sparkdash_add_path "$SPARKDASH_PROFILE/scoop/shims"
fi
if [ -n "$LOCALAPPDATA" ]; then
  SPARKDASH_LOCAL=$(sparkdash_win_dir "$LOCALAPPDATA")
  sparkdash_add_path "$SPARKDASH_LOCAL/Microsoft/WinGet/Links"
  sparkdash_add_path "$SPARKDASH_LOCAL/Programs/uv"
  sparkdash_add_path "$SPARKDASH_LOCAL/Programs/uv/bin"
fi
if command -v where.exe >/dev/null 2>&1; then
  for SPARKDASH_EXE in uv uv.exe tool-eval-bench tool-eval-bench.exe; do
    SPARKDASH_WHERE=$(where.exe "$SPARKDASH_EXE" 2>/dev/null | tr -d '\r' | head -n 1)
    if [ -n "$SPARKDASH_WHERE" ]; then
      sparkdash_add_path "$(dirname "$(sparkdash_win_dir "$SPARKDASH_WHERE")")"
    fi
  done
fi
export PATH
`;

const isWindows = (platform) => String(platform || "").toLowerCase() === "windows";

function pathLine(platform) {
  return isWindows(platform) ? WINDOWS_PATH_LINE : PATH_LINE;
}

const UV_INSTALL_LINUX = "curl -LsSf https://astral.sh/uv/install.sh | sh";
const UV_INSTALL_WINDOWS = 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"';

/** The official uv installer command for the Spark's OS. */
export function uvInstallCommand(platform) {
  return isWindows(platform) ? UV_INSTALL_WINDOWS : UV_INSTALL_LINUX;
}

/** Locate uv (Windows may install it as uv.exe, which plain `command -v uv` can miss). */
const FIND_UV = 'command -v uv 2>/dev/null || command -v uv.exe 2>/dev/null || true';

export function runDirRef(runId) {
  return `~/.cache/sparkdash/tooleval/${runId}`;
}

function wrap(program) {
  const b64 = Buffer.from(program, "utf8").toString("base64");
  return `bash -c "$(printf %s '${b64}' | base64 -d)"`;
}

/**
 * Windows OpenSSH hands the remote command to cmd.exe, which rejects command
 * lines over 8191 characters and mangles `bash -c "$(printf %s ...)` (quotes
 * and `$()`). PowerShell -EncodedCommand also base64-encodes the whole script
 * as UTF-16LE (2.67x), so a Tool Eval program exceeds the limit before it can
 * run. Send a gzip-compressed program inside a compact plain -Command loader
 * instead: the command stays a few KB, and the loader avoids double quotes and
 * percent signs so cmd.exe passes it through unchanged.
 *
 * The decoded bash script is written to a temp file and run with Git Bash so
 * stdin stays available for secrets (unlike `bash -s`, which would consume
 * stdin for the program text). Pick Git Bash explicitly: Windows' own
 * System32\bash.exe is WSL, where the Windows uv.exe/tool-eval-bench.exe aren't
 * on PATH and cygpath/USERPROFILE paths differ.
 */
function wrapWindows(program) {
  const payload = zlib.gzipSync(Buffer.from(program, "utf8"), { level: 9 }).toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$b=[Convert]::FromBase64String('${payload}')`,
    "$m=New-Object IO.MemoryStream(,$b)",
    "$z=New-Object IO.Compression.GZipStream($m,[IO.Compression.CompressionMode]::Decompress)",
    "$r=New-Object IO.StreamReader($z,[Text.Encoding]::UTF8)",
    "$s=$r.ReadToEnd()",
    "$r.Dispose();$z.Dispose();$m.Dispose()",
    "$s=$s.Replace([string][char]13+[char]10,[string][char]10)",
    "if(-not $s.EndsWith([string][char]10)){$s+=[char]10}",
    "$d=Join-Path $env:TEMP 'sparkdash-tooleval'",
    "$null=New-Item -ItemType Directory -Force -Path $d",
    "$p=Join-Path $d ('te-'+[guid]::NewGuid().ToString('N')+'.sh')",
    "$u=New-Object Text.UTF8Encoding $false",
    "[IO.File]::WriteAllText($p,$s,$u)",
    "$e=1",
    "try{",
    "$b2=$null",
    "$roots=@()",
    "if($env:ProgramFiles){$roots+=(Join-Path $env:ProgramFiles 'Git')}",
    "if(${env:ProgramFiles(x86)}){$roots+=(Join-Path ${env:ProgramFiles(x86)} 'Git')}",
    "if($env:LOCALAPPDATA){$roots+=(Join-Path $env:LOCALAPPDATA 'Programs\\Git')}",
    "$g=@(Get-Command git.exe -ErrorAction SilentlyContinue)[0]",
    "if($g){$roots+=(Split-Path (Split-Path $g.Source -Parent) -Parent)}",
    "foreach($root in $roots){foreach($rel in @('bin\\bash.exe','usr\\bin\\bash.exe')){$c=Join-Path $root $rel;if(-not $b2 -and (Test-Path $c)){$b2=$c}}}",
    "if(-not $b2){$b2=(Get-Command bash -ErrorAction Stop).Source}",
    "& $b2 $p",
    "$e=$LASTEXITCODE",
    "}finally{",
    "Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue",
    "}",
    "exit $e",
  ].join(";");
  if (/["%]/.test(script)) throw new Error("unsafe character in PowerShell command");
  return `powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${script}"`;
}

/** Linux: historical `bash -c "$(printf|base64 -d)"` wrap. Windows: short PowerShell temp-file runner using Git Bash. */
export function encodeToolEvalProgram(program, platform) {
  return isWindows(platform) ? wrapWindows(program) : wrap(program);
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
# Windows Git Bash has no setsid/process groups: terminate the whole Windows process tree instead.
killtree() {
  command -v taskkill.exe >/dev/null 2>&1 || return 1
  WINPID=$(cat "/proc/$PID/winpid" 2>/dev/null || true)
  case "$WINPID" in ''|*[!0-9]*) return 1 ;; esac
  taskkill.exe //PID "$WINPID" //T //F >/dev/null 2>&1
}
# Follow events (stderr JSONL) and output together; tail prints a "==> file <==" header whenever the source changes.
follow() {
  tail -n "$1" -F "$E" "$L" 2>/dev/null &
  T=$!
  while alive; do sleep 1; done
  # Git Bash's tail -F polls about once a second; give it a full cycle to emit the final lines.
  if command -v setsid >/dev/null 2>&1; then sleep 1; else sleep 2; fi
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
${pathLine(platform)}
${dirs(runId)}
${HELPERS}
BIN=$(command -v tool-eval-bench 2>/dev/null || command -v tool-eval-bench.exe 2>/dev/null) || { echo "[sparkdash] tool-eval-bench is not installed on this Spark. Use Set up on the Tool Eval page to install it."; echo "${TX}127"; exit 0; }
if [ "$PID" != 0 ] && alive; then echo "[sparkdash] this run is already running"; echo "${TX}-1"; exit 0; fi
mapfile -d '' -t ARGS < <(printf %s '${argvB64}' | base64 -d)
${EXPAND_HOME}
cd "$WD" || exit 1
rm -f "$X" "$R"; : > "$L"; : > "$E"
printf '[sparkdash] %s\\n' "$(printf %s '${displayB64}' | base64 -d)" >> "$L"
RUNNER='X="$1"; P="$2"; shift 2; "$@"; echo $? > "$X"; rm -f "$P"'
if command -v setsid >/dev/null 2>&1; then
  setsid bash -c "$RUNNER" _ "$X" "$P" "$BIN" "\${ARGS[@]}" >> "$L" 2>> "$E" < /dev/null &
else
  nohup bash -c "$RUNNER" _ "$X" "$P" "$BIN" "\${ARGS[@]}" >> "$L" 2>> "$E" < /dev/null &
fi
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
${dirs(runId)}
${HELPERS}
# A run that was only just started may not have written its pid yet: give it a moment before concluding "not running".
for i in 1 2 3 4 5 6 7 8 9 10; do [ -f "$P" ] || [ -f "$X" ] && break; sleep 0.5; done
PID=$(cat "$P" 2>/dev/null || echo 0)
if [ "$PID" = 0 ] || ! alive; then echo "not running"; exit 0; fi
if killtree; then
  for i in 1 2 3 4 5 6 7 8; do alive || break; sleep 0.5; done
  if alive; then echo "killed"; else echo "stopped"; fi
  exit 0
fi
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
${pathLine(platform)}
BIN=$(command -v tool-eval-bench 2>/dev/null || command -v tool-eval-bench.exe 2>/dev/null) || { echo "tool-eval-bench is not installed"; echo "${TX}127"; exit 0; }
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
${pathLine(platform)}
BIN=$(command -v tool-eval-bench 2>/dev/null || command -v tool-eval-bench.exe 2>/dev/null); echo "BIN=\${BIN:-}"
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
echo "UV=$(${FIND_UV})"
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
  const hint = uvInstallCommand(platform);
  return encodeToolEvalProgram(`
${pathLine(platform)}
UV_BIN=$(${FIND_UV})
[ -n "$UV_BIN" ] || { echo "[sparkdash] uv is not installed on this Spark."; echo "[sparkdash] Install it first (${hint}), then retry."; echo "${TX}127"; exit 0; }
# On Windows uv may be installed only as uv.exe: call the resolved binary even when the install command says uv.
uv() { "$UV_BIN" "$@"; }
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

/** Is a run still alive, and how did it end? Prints ALIVE or EXIT=<code> (or GONE). */
export function buildCheckProgram({ runId, platform } = {}) {
  return encodeToolEvalProgram(`
${dirs(runId)}
${HELPERS}
[ -d "$RD" ] || { echo GONE; exit 0; }
if [ "$PID" != 0 ] && alive; then echo ALIVE; else echo "EXIT=$(cat "$X" 2>/dev/null || echo -1)"; fi
`, platform);
}
