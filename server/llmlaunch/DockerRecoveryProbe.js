const ID = /^[a-f0-9]{64}$/;
const RUN_TOKEN = /^[a-f0-9]{24}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const TIMEOUT = 5_000;
const MAX_OUTPUT = 65_536;
const INSPECT = '{"id":{{json .Id}},"name":{{json .Name}},"runToken":{{json (index .Config.Labels "io.sparkdash.recovery-run")}},"networkMode":{{json .HostConfig.NetworkMode}},"ports":{{if .State.Running}}{{json .NetworkSettings.Ports}}{{else}}{{json .HostConfig.PortBindings}}{{end}},"state":{"Status":{{json .State.Status}},"Running":{{json .State.Running}},"Paused":{{json .State.Paused}},"Restarting":{{json .State.Restarting}},"Dead":{{json .State.Dead}},"Pid":{{json .State.Pid}},"ExitCode":{{json .State.ExitCode}},"OOMKilled":{{json .State.OOMKilled}},"Error":{{if .State.Error}}true{{else}}""{{end}},"StartedAt":{{json .State.StartedAt}},"FinishedAt":{{json .State.FinishedAt}}},"execIds":{{json .ExecIDs}}}';
const EVENT = '{"Action":{{json (index (split (printf "%s" .Action) ":") 0)}},"Actor":{"ID":{{json .Actor.ID}},"Attributes":{"exitCode":{{json (index .Actor.Attributes "exitCode")}},"execID":{{json (index .Actor.Attributes "execID")}}}},"TimeNano":{{.TimeNano}}}';

const PROC = String.raw`
set -euo pipefail
pids=$(docker top "$1" -eo pid | head -c 16385)
[[ $(wc -c <<< "$pids") -le 16384 ]]
read -r btime < <(sed -n 's/^btime //p' /proc/stat)
printf 'clock %s %s\n' "$btime" "$(getconf CLK_TCK)"
for pid in $pids; do
  [[ $pid == PID ]] && continue
  [[ $pid =~ ^[0-9]+$ ]] || exit 1
  { read -r stat < "/proc/$pid/stat"; } 2>/dev/null || exit 1
  read -ra fields <<< "\${stat##*) }"
  state=\${fields[0]} parent=\${fields[1]} ticks=\${fields[19]}
  [[ $state != Z && $state != X ]] || continue
  # Command-line arguments can contain secrets. Only emit role and proc identity.
  { mapfile -d '' -n 513 -t argv < "/proc/$pid/cmdline"; } 2>/dev/null || exit 1
  argc=\${#argv[@]}
  (( argc < 513 )) || exit 1
  (( argc > 0 )) || continue
  { read -r after < "/proc/$pid/stat"; } 2>/dev/null || exit 1
  read -ra now <<< "\${after##*) }"
  [[ \${now[0]} != Z && \${now[0]} != X && \${now[1]} == "$parent" && \${now[19]} == "$ticks" ]] || continue
  printf 'parent %s %s %s\n' "$pid" "$ticks" "$parent"
  exe=\${argv[0]##*/}
  if [[ $pid == "$2" ]]; then
    kind=other
    if [[ $exe == sleep && $argc == 2 && \${argv[1]} == infinity ]] ||
       [[ $exe == tail && $argc == 3 && \${argv[1]} == -f && \${argv[2]} == /dev/null ]]; then
      kind=sleep
    fi
    printf 'init %s %s %s %s\n' "$pid" "$ticks" "$parent" "$kind"
  fi
  if [[ \${argv[0]} =~ ^VLLM::EngineCore(_DP[0-9]+)?$ ]]; then
    printf 'engine %s %s %s\n' "$pid" "$ticks" "$parent"
    continue
  fi
  i=0 mode=serve model= served= port=8000 modelCount=0 servedCount=0 portCount=0
  if [[ $exe =~ ^python([0-9]+(\.[0-9]+)?)?$ ]]; then
    i=1
    if [[ \${argv[1]-} == -m && \${argv[2]-} == vllm.entrypoints.openai.api_server ]]; then
      i=3 mode=module
    elif [[ \${argv[1]-} == -m && \${argv[2]-} == vllm ]]; then
      i=3
    elif (( argc > 1 )) && [[ \${argv[1]##*/} == vllm ]]; then
      i=2
    else
      continue
    fi
  elif [[ $exe == vllm ]]; then
    i=1
  else
    continue
  fi
  if [[ $mode == serve ]]; then
    [[ \${argv[i]-} == serve ]] || continue
    (( i += 1 ))
    if [[ \${argv[i]-} != -* ]]; then
      model=\${argv[i]-} modelCount=1
      (( i += 1 ))
    fi
  fi
  while (( i < argc )); do
    case \${argv[i]} in
      --model) (( i += 1 )); model=\${argv[i]-}; (( modelCount += 1 ));;
      --model=*) model=\${argv[i]#*=}; (( modelCount += 1 ));;
      --port) (( i += 1 )); port=\${argv[i]-}; (( portCount += 1 ));;
      --port=*) port=\${argv[i]#*=}; (( portCount += 1 ));;
      --served-model-name)
        (( i += 1 )); served=\${argv[i]-}; (( servedCount += 1 ));
        [[ \${argv[i+1]-} == -* || $((i+1)) == "$argc" ]] || servedCount=2;;
      --served-model-name=*)
        served=\${argv[i]#*=}; (( servedCount += 1 ));
        [[ \${argv[i+1]-} == -* || $((i+1)) == "$argc" ]] || servedCount=2;;
      --) modelCount=2; break;;
    esac
    (( i += 1 ))
  done
  if [[ $portCount -le 1 && $port == "$4" && $modelCount -eq 1 && -n $model && ( ( $servedCount -eq 0 && $model == "$3" ) ||
     ( $servedCount -eq 1 && $served == "$3" ) ) ]]; then
    printf 'api %s %s %s\n' "$pid" "$ticks" "$parent"
  else
    printf 'other-api\n'
  fi
done
printf 'end\n'
`.replaceAll('\\${', '${');

const PORT = String.raw`
set -eu
printf -v port '%04X' "$1"
tcp="/proc/net/tcp"
if (( $# == 2 )); then tcp=$2; fi
for file in "$tcp" "$tcp"6; do
  if [[ $file == "$tcp"6 && ! -e $file ]]; then continue; fi
  [[ -r $file ]] || exit 1
  while read -r slot local remote state rest; do
    if [[ $state == 0A && $local == *:"$port" ]]; then exit 1; fi
  done < "$file"
done
printf 'vacant\n'
`;

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function bash(program, args) {
  const encoded = Buffer.from(program).toString('base64');
  return `bash -c "$(printf %s '${encoded}' | base64 -d)" -- ${args}`;
}

function parseProc(output, initPid) {
  const lines = output.trim().split('\n');
  const clock = /^clock (\d+) (\d+)$/.exec(lines.shift());
  if (!clock || lines.pop() !== 'end') return null;
  const boot = Number(clock[1]);
  const hz = Number(clock[2]);
  if (!Number.isSafeInteger(boot) || boot <= 0 || hz < 1 || hz > 100_000) return null;
  const result = { boot, hz, engines: [], parents: new Map() };
  for (const line of lines) {
    const match = /^(init|api|engine|parent) ([1-9]\d*) ([1-9]\d*) (\d+)(?: (sleep|other))?$/.exec(line);
    if (!match) return null;
    const [, kind, pid, ticks, parent, initKind] = match;
    const proc = { pid: Number(pid), ticks: Number(ticks), parent: Number(parent) };
    if (!Object.values(proc).every(Number.isSafeInteger)) return null;
    if (kind === 'parent') {
      if (result.parents.has(proc.pid)) return null;
      result.parents.set(proc.pid, proc);
    } else if (kind === 'engine') result.engines.push(proc);
    else if (result[kind]) return null;
    else result[kind] = kind === 'init' ? { ...proc, kind: initKind } : proc;
  }
  return result.init?.pid === initPid && result.init.kind ? result : null;
}

function sameProcess(a, b) {
  return !!a && !!b && a.pid === b.pid && a.ticks === b.ticks;
}

function execRoot(proc) {
  const { api, init, parents } = proc;
  if (!api || init.kind !== 'sleep' || !init.parent) return null;
  let child = api;
  // All ancestors must be witnessed in docker top, up to a sibling of init.
  for (let hops = 0; hops <= parents.size && child.pid !== init.pid; hops++) {
    if (child.parent === init.parent) return child;
    const parent = parents.get(child.parent);
    if (!parent || parent.ticks > child.ticks) return null;
    child = parent;
  }
  return null;
}

function matchingRun(previous, info) {
  return previous?.state === 'healthy' && previous.id === info.id && previous.run === info.state.StartedAt;
}

function unexpectedExit(code) {
  return Number.isInteger(code) && code > 0 && code < 125;
}

/** Read-only evidence; failures (including incomplete Docker history) never authorize a restart. */
export async function snapshotDockerRank(unit, target, previous, exec) {
  const { backend, model, port, container, head, runToken } = target;
  if (typeof runToken !== 'string' || !RUN_TOKEN.test(runToken) ||
      typeof container !== 'string' || !NAME.test(container) || typeof model !== 'string' ||
      !model || model.length > 1024 || /[\x00-\x1f\x7f]/.test(model) || !Number.isInteger(port) ||
      port < 1 || port > 65535 || typeof head !== 'boolean' ||
      (backend !== 'tensorfold' && (backend !== 'vllm' || !head))) return null;

  async function run(command) {
    // Preserve the command's success across the size-limiting pipe.
    const end = '\n__SPARKDASH_DOCKER_OK__';
    const text = await exec(unit, `{ ${command} 2>/dev/null && printf '\\n__SPARKDASH_DOCKER_OK__\\n'; } | head -c ${MAX_OUTPUT + 1}`, TIMEOUT);
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_OUTPUT || !text.trimEnd().endsWith(end)) {
      throw new Error('invalid Docker evidence');
    }
    return text.trimEnd().slice(0, -end.length);
  }

  async function inspect() {
    const info = JSON.parse(await run(`docker inspect --type container --format ${quote(INSPECT)} -- ${quote(container)}`));
    if (!info || typeof info.id !== 'string' || !ID.test(info.id) || info.name !== `/${container}` ||
        info.runToken !== runToken || !info.state ||
        (info.execIds !== null && (!Array.isArray(info.execIds) || !info.execIds.every(id => typeof id === 'string' && ID.test(id))))) return null;
    // An exposed but unpublished port cannot serve the Spark host endpoint.
    // Docker drops active bindings after exit; inspect returns their configured values then.
    if (head && info.networkMode !== 'host') {
      const bindings = info.ports?.[`${port}/tcp`];
      if (!Array.isArray(bindings) || !bindings.some(binding => binding?.HostPort === String(port))) return null;
    }
    const { Paused, Restarting, Dead, Error: error, StartedAt } = info.state;
    if (Paused !== false || Restarting !== false || Dead !== false || error !== '' ||
        typeof StartedAt !== 'string' || !Number.isFinite(Date.parse(StartedAt)) || Date.parse(StartedAt) <= 0) return null;
    return info;
  }

  async function events(info) {
    const text = (await run(`docker events --since ${quote(info.state.StartedAt)} --until "$(date +%s.%N)" --filter type=container --filter container=${info.id} --format ${quote(EVENT)}`)).trim();
    if (!text) return null;
    const rows = text.split('\n').map(line => JSON.parse(line));
    // Docker's bounded event history can lose old events. Without the run's start
    // as a lower bound, a missing operator action is not evidence of its absence.
    const lower = Date.parse(info.state.StartedAt);
    if (rows.length >= 256 || rows[0]?.Action !== 'start' || rows.some(row => row.Actor?.ID !== info.id ||
        !Number.isFinite(row.TimeNano) || Math.floor(row.TimeNano / 1e6) < lower ||
        ['kill', 'stop', 'restart', 'pause', 'unpause', 'destroy', 'rename'].includes(row.Action))) return null;
    return rows;
  }

  try {
    const info = await inspect();
    if (!info) return null;
    const state = info.state;
    const running = state.Running === true && state.Status === 'running' && Number.isSafeInteger(state.Pid) && state.Pid > 0;
    const base = { id: info.id, run: state.StartedAt };
    const identity = `${info.id}:${state.StartedAt}`;
    const startedAt = Date.parse(state.StartedAt);
    if (backend === 'tensorfold') {
      if (running) return { state: 'healthy', ...base, identity, startedAt };
      if (!matchingRun(previous, info) || state.Running !== false || state.Status !== 'exited' || state.Pid !== 0 ||
          !(unexpectedExit(state.ExitCode) || (state.ExitCode === 137 && state.OOMKilled === true))) return null;
      const rows = await events(info);
      const die = rows?.at(-1);
      if (die?.Action !== 'die' || rows.some(row => row.Action === 'exec_start') ||
          die.Actor.Attributes?.exitCode !== String(state.ExitCode) ||
          !(Math.floor(die.TimeNano / 1e6) >= Date.parse(state.FinishedAt))) return null;
      if (head && (await run(bash(PORT, port))).trim() !== 'vacant') return null;
      const after = await inspect();
      if (!after || !matchingRun(previous, after) || JSON.stringify(after.state) !== JSON.stringify(state)) return null;
      return { state: 'crashed', ...base, identity };
    }

    if (!running) return null;
    const processes = async () => parseProc(
      await run(bash(PROC, `${info.id} ${state.Pid} ${quote(model)} ${port}`)), state.Pid,
    );
    const proc = await processes();
    if (!proc) return null;
    const after = await inspect();
    if (!after || after.id !== info.id || JSON.stringify(after.state) !== JSON.stringify(state) ||
        JSON.stringify(after.execIds) !== JSON.stringify(info.execIds)) return null;
    const { api, init, engines, boot, hz } = proc;
    const engine = api && engines.find(candidate => candidate.parent === api.pid && candidate.ticks >= api.ticks);
    const execIds = info.execIds ?? [];
    const root = execIds.length === 1 ? execRoot(proc) : null;
    const execId = root ? execIds[0] : null;
    if (api && engine && engines.length === 1 && (execIds.length === 0 || execId)) {
      const apiStartedAt = boot * 1000 + api.ticks * 1000 / hz;
      if (apiStartedAt < startedAt - 1000) return null;
      return { state: 'healthy', ...base, identity: `${identity}:${boot}:${init.pid}:${init.ticks}:${api.pid}:${api.ticks}:${engine.pid}:${engine.ticks}`,
        startedAt: apiStartedAt, boot, hz, init, api, engine, execId, execRoot: root };
    }

    if (!matchingRun(previous, info) || boot !== previous.boot || hz !== previous.hz || !sameProcess(init, previous.init) || engines.length) return null;
    const apiSurvives = sameProcess(api, previous.api) && api.parent === previous.api.parent;
    if (!apiSurvives && (api || !previous.execId || init.kind !== 'sleep' || execIds.length)) return null;
    if (apiSurvives && (execIds.length !== Number(!!previous.execId) ||
        (previous.execId && (execId !== previous.execId || !sameProcess(root, previous.execRoot))))) return null;

    const rows = await events(info);
    if (!rows || rows.some(row => ['start', 'die'].includes(row.Action) && row !== rows[0])) return null;
    // Scope exec history to the tracked invocation, ignoring earlier execs.
    const begin = previous.execId ? rows.findIndex(row => row.Action === 'exec_create' &&
      row.Actor.Attributes?.execID === previous.execId) : 0;
    if (begin < 0) return null;
    const invocation = rows.slice(begin);
    const launches = invocation.filter(row => row.Action === 'exec_start');
    const exits = invocation.filter(row => row.Action === 'exec_die');
    const created = invocation.filter(row => row.Action === 'exec_create');
    if (launches.length !== Number(!!previous.execId) || created.length !== launches.length ||
        [...launches, ...created, ...exits].some(row => row.Actor.Attributes?.execID !== previous.execId)) return null;
    if (apiSurvives ? exits.length !== 0 : exits.length !== 1 ||
        !unexpectedExit(Number(exits[0]?.Actor.Attributes?.exitCode)) || exits[0].TimeNano < launches[0].TimeNano) return null;
    const confirmed = await processes();
    if (!confirmed || confirmed.boot !== boot || confirmed.hz !== hz || !sameProcess(confirmed.init, init) ||
        confirmed.engines.length || (apiSurvives ? !sameProcess(confirmed.api, api) : !!confirmed.api) ||
        (root && !sameProcess(execRoot(confirmed), root))) return null;
    // Docker can keep a published host port occupied after the serving exec exits.
    if (!apiSurvives && (await run(bash(PORT, `${port} /proc/${state.Pid}/net/tcp`))).trim() !== 'vacant') return null;
    const final = await inspect();
    if (!final || final.id !== info.id || JSON.stringify(final.state) !== JSON.stringify(state) ||
        JSON.stringify(final.execIds) !== JSON.stringify(info.execIds)) return null;
    return { state: 'crashed', ...base, identity: previous.identity };
  } catch {
    // Transport errors, malformed or truncated output, and inaccessible proc data
    // cannot be distinguished from incomplete evidence. Don't surface raw output.
    return null;
  }
}
