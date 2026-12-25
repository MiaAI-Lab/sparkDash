/**
 * SparkBreeze management routes for Linux DGX Spark units:
 * - Pinned SHA-256 GitHub release installer (arthurbkeller/sparkbreeze v1.0.0),
 *   keeping GPL-2.0-only kernel/daemon code unbundled from Apache-2.0 sparkDash.
 * - Service control (start / stop / restart spark-fan.service to switch between
 *   SparkBreeze's 5-step 24/7 curve and factory stock EC cooling).
 * - Optional GB10 efficiency clock caps (3.3 GHz CPU + 300–2,300 MHz GPU, with
 *   optional spark-clock-caps.service boot persistence and synchronized
 *   /run/sparkdash/gpu-clock-cap marker).
 */
import { runProgram } from "../gpuclock/GpuClockManager.js";
import { parseSudoPassword } from "../gpuclock/commands.js";
import { passwordAllowed } from "../gpuclock/routes.js";
import { SparkBreezeProbe } from "../collectors/SparkBreezeProbe.js";
import { SudoPasswordGuard } from "../util/sudoPasswordGuard.js";

function parseKeyValueOutput(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of String(raw ?? "").split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export const SPARKBREEZE_VERSION = "1.0.0";
export const SPARKBREEZE_COMMIT = "6b4f453acda486fc76e543c22943bbcf89afbd18";
export const SPARKBREEZE_TARBALL_URL = `https://github.com/arthurbkeller/sparkbreeze/archive/${SPARKBREEZE_COMMIT}.tar.gz`;
export const SPARKBREEZE_TARBALL_SHA256 =
  "4277911d9a5abca28b586f873b4e851d3a0167283682edb26c3cd85853c51f0b";

export function sparkBreezeUnsupportedReason(spark) {
  if (!spark) return "Spark not found";
  if (
    spark.kind === "host" ||
    spark.kind === "mac" ||
    spark.kind === "nas" ||
    ["windows", "darwin"].includes(spark.platform)
  ) {
    return "SparkBreeze requires a Linux DGX Spark";
  }
  return null;
}

/**
 * Validate optional one-time UEFI MOK enrollment password (8 to 16 printable ASCII chars).
 * Passed exclusively over stdin/env, never in argv.
 * @param {unknown} v
 * @returns {string | null}
 */
export function parseMokPassword(v) {
  if (v === undefined || v === null || v === "") return null;
  if (
    typeof v !== "string" ||
    v.length < 8 ||
    v.length > 16 ||
    !/^[\x20-\x7e]{8,16}$/.test(v)
  ) {
    throw Object.assign(
      new Error("mokPassword must be 8 to 16 printable ASCII characters"),
      { status: 400 }
    );
  }
  return v;
}

/**
 * Pack sudoPassword and mokPassword onto a single base64-framed stdin line for runProgram.
 * Returns null when neither secret is supplied.
 */
export function packSecretEnvelope(sudoPassword, mokPassword) {
  if (!sudoPassword && !mokPassword) return null;
  const sB64 = Buffer.from(sudoPassword || "", "utf8").toString("base64");
  const mB64 = Buffer.from(mokPassword || "", "utf8").toString("base64");
  return `${sB64}:${mB64}`;
}

const SECRET_PREAMBLE = `set -eu
RAW_SEC=\${SPARKDASH_SUDO_PW-}
unset SPARKDASH_SUDO_PW
PW=""
MOK_PW=""
if [ -n "$RAW_SEC" ]; then
  PW=$(printf '%s' "\${RAW_SEC%%:*}" | base64 -d 2>/dev/null || true)
  MOK_PW=$(printf '%s' "\${RAW_SEC#*:}" | base64 -d 2>/dev/null || true)
fi
unset RAW_SEC
clean_msg() { printf '%s' "$1" | tr '\\r\\n' '  ' | tr -cd 'A-Za-z0-9 .,:;_=()/@+-' | head -c 260; }
fail() { printf 'RESULT=error\\nCODE=%s\\nMSG=%s\\n' "$1" "$(clean_msg "$2")"; exit 0; }
if [ "$(id -u)" = 0 ]; then
  as_root() { "$@"; }
elif [ -n "$PW" ]; then
  if ! printf '%s\\n' "$PW" | LC_ALL=C sudo -S -p '' -v >/dev/null 2>&1; then
    fail bad-password "sudo password was rejected"
  fi
  as_root() { printf '%s\\n' "$PW" | LC_ALL=C sudo -S -p '' "$@"; }
else
  if ! LC_ALL=C sudo -n true >/dev/null 2>&1; then
    fail no-sudo "passwordless sudo or a sudo password is required"
  fi
  as_root() { sudo -n "$@"; }
fi`;

/**
 * Pinned SparkBreeze v1.0.0 installer program.
 * Verifies SHA-256 of the upstream archive, runs static daemon unit tests, handles
 * headless MOK hash import when UEFI Secure Boot is active, and runs bootstrap-node.sh --no-reboot.
 */
export const INSTALL_PROGRAM = `${SECRET_PREAMBLE}
for bin in curl sha256sum tar openssl python3; do
  command -v "$bin" >/dev/null 2>&1 || fail missing-dep "$bin is required on the Spark"
done
KVER=$(uname -r)
if [ ! -d "/lib/modules/$KVER/build" ]; then
  fail missing-headers "Missing kernel headers at /lib/modules/$KVER/build"
fi
if [ -e /sys/class/rtc/rtc0/time ] && ! head -c 32 /sys/class/rtc/rtc0/time >/dev/null 2>&1; then
  fail ec-latch "EC mailbox appears latched (rtc0 I/O error). Run sudo poweroff, unplug AC power for 60 s, then retry."
fi
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --connect-timeout 15 --max-time 120 '${SPARKBREEZE_TARBALL_URL}' -o "$tmp/sparkbreeze.tar.gz" || fail download-failed "Failed to download SparkBreeze archive from GitHub"
printf '%s  %s\\n' '${SPARKBREEZE_TARBALL_SHA256}' "$tmp/sparkbreeze.tar.gz" | sha256sum -c - >/dev/null 2>&1 || fail checksum-failed "SparkBreeze archive SHA-256 verification failed"
mkdir -p "$tmp/src"
tar -xzf "$tmp/sparkbreeze.tar.gz" -C "$tmp/src"
SRC="$tmp/src/sparkbreeze-${SPARKBREEZE_COMMIT}"
[ -f "$SRC/scripts/bootstrap-node.sh" ] || fail corrupt-archive "SparkBreeze archive missing scripts/bootstrap-node.sh"
python3 "$SRC/tests/test_daemon.py" >"$tmp/self-test.log" 2>&1 || fail self-test-failed "SparkBreeze self-test failed: $(tail -n 3 "$tmp/self-test.log")"

MOK_DIR="/var/lib/sparkbreeze/mok"
KEY="$MOK_DIR/MOK.priv"
CERT="$MOK_DIR/MOK.der"
as_root install -d -m 0700 "$MOK_DIR"
if { as_root test -f "$KEY" && ! as_root test -f "$CERT"; } || { ! as_root test -f "$KEY" && as_root test -f "$CERT"; }; then
  fail partial-mok "Partial MOK keypair found in $MOK_DIR; refusing to overwrite"
fi
if ! as_root test -f "$KEY" && ! as_root test -f "$CERT"; then
  HOSTN=$(hostname 2>/dev/null || echo spark)
  as_root openssl req -new -x509 -newkey rsa:2048 -nodes \\
    -keyout "$KEY" -outform DER -out "$CERT" -days 3650 \\
    -subj "/CN=SparkBreeze Module Signing ($HOSTN)/" \\
    -addext "extendedKeyUsage=codeSigning" >/dev/null 2>&1 || fail mok-gen-failed "Failed to generate local MOK keypair"
  as_root chmod 0600 "$KEY"
  as_root chmod 0644 "$CERT"
fi
CERT_FP=$(as_root openssl x509 -inform DER -in "$CERT" -noout -fingerprint -sha1 | cut -d= -f2)

SB_ENABLED=0
if command -v mokutil >/dev/null 2>&1 && mokutil --sb-state 2>/dev/null | grep -qi 'SecureBoot enabled'; then
  SB_ENABLED=1
fi

if [ "$SB_ENABLED" = "1" ]; then
  ENROLLED=$(mokutil --list-enrolled 2>&1 || true)
  QUEUED=$(mokutil --list-new 2>&1 || true)
  FP_LC=$(printf '%s' "$CERT_FP" | tr 'A-Z' 'a-z')
  ENROLLED_LC=$(printf '%s' "$ENROLLED" | tr 'A-Z' 'a-z')
  QUEUED_LC=$(printf '%s' "$QUEUED" | tr 'A-Z' 'a-z')
  case "$ENROLLED_LC" in
    *"$FP_LC"*) ;;
    *)
      case "$QUEUED_LC" in
        *"$FP_LC"*) ;;
        *)
          if [ -z "$MOK_PW" ]; then
            printf 'RESULT=error\\nCODE=mok-password-required\\nMOK_FP=%s\\nMSG=%s\\n' "$CERT_FP" "UEFI Secure Boot is enabled and MOK ($CERT_FP) is not enrolled yet. Enter an 8 to 16 character one-time MOK password to queue UEFI enrollment."
            exit 0
          fi
          printf '%s\\n' "$MOK_PW" | mokutil --generate-hash >"$tmp/mok.hash" 2>/dev/null || fail mok-hash-failed "Failed to generate MOK password hash"
          if ! as_root mokutil --import --hash-file "$tmp/mok.hash" "$CERT" >"$tmp/mok-import.log" 2>&1; then
            rm -f "$tmp/mok.hash"
            fail mok-import-failed "mokutil --import failed: $(tail -n 3 "$tmp/mok-import.log")"
          fi
          rm -f "$tmp/mok.hash"
          ;;
      esac
      ;;
  esac
  if ! as_root bash "$SRC/scripts/bootstrap-node.sh" --no-reboot >"$tmp/bootstrap.log" 2>&1; then
    fail bootstrap-failed "SparkBreeze bootstrap failed: $(tail -n 6 "$tmp/bootstrap.log")"
  fi
  if grep -q 'BOOTSTRAP_LIVE_PASS' "$tmp/bootstrap.log"; then
    printf 'RESULT=ok\\nMODE=live\\nMOK_FP=%s\\n' "$CERT_FP"
  else
    printf 'RESULT=ok\\nMODE=mok-staged\\nMOK_FP=%s\\n' "$CERT_FP"
  fi
  exit 0
fi

# Secure Boot disabled: build via DKMS, install daemon & units, and activate immediately without MOK reboot.
if ! command -v dkms >/dev/null 2>&1; then
  as_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq dkms >"$tmp/dkms-apt.log" 2>&1 || fail dkms-install-failed "Failed to install dkms"
fi
as_root install -d -m 0755 /etc/dkms/framework.conf.d
printf 'mok_signing_key="%s"\\nmok_certificate="%s"\\n' "$KEY" "$CERT" >"$tmp/sparkbreeze-sign.conf"
as_root install -m 0644 "$tmp/sparkbreeze-sign.conf" /etc/dkms/framework.conf.d/sparkbreeze-sign.conf
as_root dkms remove dgx-spark-fan/1.0.0 --all >/dev/null 2>&1 || true
as_root rm -rf /usr/src/dgx-spark-fan-1.0.0
as_root install -d -m 0755 /usr/src/dgx-spark-fan-1.0.0
as_root install -m 0644 "$SRC/kernel/dgx_spark_fan.c" "$SRC/kernel/Makefile" "$SRC/kernel/dkms.conf" /usr/src/dgx-spark-fan-1.0.0/
as_root dkms add dgx-spark-fan/1.0.0 >"$tmp/dkms.log" 2>&1 || fail dkms-failed "dkms add failed: $(tail -n 4 "$tmp/dkms.log")"
as_root dkms build dgx-spark-fan/1.0.0 -k "$KVER" >>"$tmp/dkms.log" 2>&1 || fail dkms-failed "dkms build failed: $(tail -n 4 "$tmp/dkms.log")"
as_root systemctl stop spark-fan.service spark-fan-module.service >/dev/null 2>&1 || true
if [ -d /sys/module/dgx_spark_fan ]; then as_root rmmod dgx_spark_fan || true; fi
as_root dkms install dgx-spark-fan/1.0.0 -k "$KVER" --force >>"$tmp/dkms.log" 2>&1 || fail dkms-failed "dkms install failed: $(tail -n 4 "$tmp/dkms.log")"
as_root install -d -m 0755 /usr/local/lib/spark-fan
as_root install -m 0755 "$SRC/daemon/load_driver.py" "$SRC/daemon/spark_fan_daemon.py" /usr/local/lib/spark-fan/
as_root install -m 0644 "$SRC/systemd/spark-fan-module.service" "$SRC/systemd/spark-fan.service" /etc/systemd/system/
as_root systemctl daemon-reload
if ! as_root systemctl enable --now spark-fan-module.service spark-fan.service >"$tmp/start.log" 2>&1; then
  fail start-failed "Failed to start SparkBreeze services: $(tail -n 4 "$tmp/start.log")"
fi
sleep 2
systemctl is-active --quiet spark-fan.service || fail start-failed "spark-fan.service is not active after startup"
printf 'RESULT=ok\\nMODE=live\\nMOK_FP=%s\\n' "$CERT_FP"
`;

/**
 * Build POSIX sh program to start, stop, or restart SparkBreeze systemd units.
 * Stopping spark-fan.service sends SIGTERM to spark_fan_daemon.py, which writes
 * policy_deci_c=0 to return control to factory stock EC 3.13.7 cooling.
 * @param {"start" | "stop" | "restart"} action
 */
export function buildServiceProgram(action) {
  if (!["start", "stop", "restart"].includes(action)) {
    throw Object.assign(new Error("action must be start, stop, or restart"), { status: 400 });
  }
  if (action === "stop") {
    return `${SECRET_PREAMBLE}
if ! systemctl cat spark-fan.service >/dev/null 2>&1; then
  fail not-installed "SparkBreeze (spark-fan.service) is not installed on this Spark"
fi
as_root systemctl stop spark-fan.service || fail stop-failed "Failed to stop spark-fan.service"
printf 'RESULT=ok\\nSTATE=stopped\\n'
`;
  }
  const verb = action === "restart" ? "restart" : "start";
  return `${SECRET_PREAMBLE}
if ! systemctl cat spark-fan.service >/dev/null 2>&1; then
  fail not-installed "SparkBreeze (spark-fan.service) is not installed on this Spark"
fi
if [ -e /sys/class/rtc/rtc0/time ] && ! head -c 32 /sys/class/rtc/rtc0/time >/dev/null 2>&1; then
  fail ec-latch "EC mailbox is latched (rtc0 I/O error). Run sudo poweroff and unplug AC power for 60 s."
fi
if ! as_root systemctl ${verb} spark-fan-module.service spark-fan.service >/tmp/.sparkbreeze-svc.$$ 2>&1; then
  msg=$(tail -n 3 /tmp/.sparkbreeze-svc.$$ 2>/dev/null || true)
  rm -f /tmp/.sparkbreeze-svc.$$
  fail service-failed "Failed to ${verb} SparkBreeze services: $msg"
fi
rm -f /tmp/.sparkbreeze-svc.$$
systemctl is-active --quiet spark-fan.service || fail service-failed "spark-fan.service did not stay active"
printf 'RESULT=ok\\nSTATE=active\\n'
`;
}

/**
 * Build POSIX sh program to apply or reset SparkBreeze's optional GB10 efficiency clock caps:
 * - Performance CPU cores (cpuinfo_max_freq > 3300000 kHz) -> 3300000 kHz (3.3 GHz), performance governor
 * - GPU graphics clock -> 300..2300 MHz (`nvidia-smi -lgc 300,2300`)
 * - Updates /run/sparkdash/gpu-clock-cap so GpuPanel and SparkCard show the 2300 MHz lock
 * - Optional boot persistence via spark-clock-caps.service
 * @param {"apply" | "reset"} mode
 * @param {{ persist?: boolean }} [opts]
 */
export function buildClockCapsProgram(mode, { persist = false } = {}) {
  if (mode === "reset") {
    return `${SECRET_PREAMBLE}
if systemctl cat spark-clock-caps.service >/dev/null 2>&1; then
  as_root systemctl disable --now spark-clock-caps.service >/dev/null 2>&1 || true
  as_root rm -f /etc/systemd/system/spark-clock-caps.service
  as_root systemctl daemon-reload >/dev/null 2>&1 || true
fi
for p in /sys/devices/system/cpu/cpufreq/policy*; do
  [ -f "$p/cpuinfo_max_freq" ] || continue
  hwmax=$(cat "$p/cpuinfo_max_freq")
  printf '%s\\n' "$hwmax" | as_root tee "$p/scaling_max_freq" >/dev/null || fail cpufreq-failed "Failed to restore CPU scaling_max_freq"
done
if command -v nvidia-smi >/dev/null 2>&1; then
  as_root nvidia-smi -rgc >/dev/null 2>&1 || fail rgc-failed "nvidia-smi -rgc failed"
fi
as_root rm -f /run/sparkdash/gpu-clock-cap
rm -f "\${HOME:-/nonexistent}/.config/sparkdash/gpu-clock-cap" 2>/dev/null || true
printf 'RESULT=ok\\nCAPS=reset\\nPERSIST=0\\n'
`;
  }

  return `${SECRET_PREAMBLE}
command -v nvidia-smi >/dev/null 2>&1 || fail no-nvidia "nvidia-smi is not available on this Spark"
found_cpu=0
for p in /sys/devices/system/cpu/cpufreq/policy*; do
  [ -f "$p/cpuinfo_max_freq" ] || continue
  found_cpu=1
  hwmax=$(cat "$p/cpuinfo_max_freq")
  printf 'performance\\n' | as_root tee "$p/scaling_governor" >/dev/null 2>&1 || true
  if [ "$hwmax" -gt 3300000 ]; then
    printf '3300000\\n' | as_root tee "$p/scaling_max_freq" >/dev/null || fail cpufreq-failed "Failed to cap CPU scaling_max_freq to 3.3 GHz"
  fi
done
[ "$found_cpu" = "1" ] || fail no-cpufreq "No /sys/devices/system/cpu/cpufreq policies found on this unit"
as_root nvidia-smi -lgc 300,2300 >/dev/null 2>&1 || fail lgc-failed "nvidia-smi -lgc 300,2300 failed"
BOOT_ID=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)
as_root mkdir -p /run/sparkdash
printf '2300 %s\\n' "$BOOT_ID" | as_root tee /run/sparkdash/gpu-clock-cap >/dev/null
${
  persist
    ? `umask 022
if [ -f /etc/systemd/system/spark-gpu-clock-limit.service ]; then
  as_root systemctl disable spark-gpu-clock-limit.service >/dev/null 2>&1 || true
  as_root rm -f /etc/systemd/system/spark-gpu-clock-limit.service
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/apply-efficiency-caps.sh" <<'SCRIPT_APPLY'
#!/usr/bin/env bash
set -euo pipefail
for p in /sys/devices/system/cpu/cpufreq/policy*; do
  [ -f "$p/cpuinfo_max_freq" ] || continue
  hwmax=$(cat "$p/cpuinfo_max_freq")
  echo performance > "$p/scaling_governor" 2>/dev/null || true
  if [[ "$hwmax" -gt 3300000 ]]; then
    echo 3300000 > "$p/scaling_max_freq"
  fi
done
for attempt in 1 2 3; do
  if nvidia-smi -lgc 300,2300; then break; fi
  [[ "$attempt" -lt 3 ]] || exit 1
  sleep 2
done
mkdir -p /run/sparkdash
echo "2300 $(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)" > /run/sparkdash/gpu-clock-cap
SCRIPT_APPLY
cat >"$tmp/reset-efficiency-caps.sh" <<'SCRIPT_RESET'
#!/usr/bin/env bash
set -euo pipefail
for p in /sys/devices/system/cpu/cpufreq/policy*; do
  [ -f "$p/cpuinfo_max_freq" ] || continue
  cat "$p/cpuinfo_max_freq" > "$p/scaling_max_freq"
done
nvidia-smi -rgc
rm -f /run/sparkdash/gpu-clock-cap
SCRIPT_RESET
cat >"$tmp/spark-clock-caps.service" <<'UNIT_EOF'
[Unit]
Description=DGX Spark Optional Standalone CPU/GPU Efficiency Caps (3.3 GHz CPU / 300-2300 MHz GPU)
After=local-fs.target nvidia-persistenced.service nv-cpu-governor.service power-profiles-daemon.service
Wants=nvidia-persistenced.service

[Service]
Type=oneshot
RemainAfterExit=yes
TimeoutStartSec=90
TimeoutStopSec=30
ExecStart=/usr/local/lib/spark-clock-caps/apply-efficiency-caps.sh
ExecStop=/usr/local/lib/spark-clock-caps/reset-efficiency-caps.sh
ExecStopPost=/bin/sh -c '[ "$$SERVICE_RESULT" = "success" ] || /usr/local/lib/spark-clock-caps/reset-efficiency-caps.sh'

[Install]
WantedBy=multi-user.target
UNIT_EOF
as_root install -d -m 0755 /usr/local/lib/spark-clock-caps
as_root install -m 0755 "$tmp/apply-efficiency-caps.sh" /usr/local/lib/spark-clock-caps/apply-efficiency-caps.sh
as_root install -m 0755 "$tmp/reset-efficiency-caps.sh" /usr/local/lib/spark-clock-caps/reset-efficiency-caps.sh
as_root install -m 0644 "$tmp/spark-clock-caps.service" /etc/systemd/system/spark-clock-caps.service
as_root systemctl daemon-reload
as_root systemctl enable --now spark-clock-caps.service >/dev/null 2>&1 || fail persist-failed "Failed to enable spark-clock-caps.service"
systemctl is-enabled --quiet spark-clock-caps.service || fail persist-failed "spark-clock-caps.service did not remain enabled"
printf 'RESULT=ok\\nCAPS=applied\\nPERSIST=1\\n'`
    : `if systemctl cat spark-clock-caps.service >/dev/null 2>&1; then
  as_root systemctl disable spark-clock-caps.service >/dev/null 2>&1 || true
  as_root rm -f /etc/systemd/system/spark-clock-caps.service
  as_root systemctl daemon-reload >/dev/null 2>&1 || true
fi
printf 'RESULT=ok\\nCAPS=applied\\nPERSIST=0\\n'`
}
`;
}

const CODE_HTTP_STATUS = {
  "bad-password": 403,
  "no-sudo": 409,
  "mok-password-required": 409,
  "not-installed": 409,
  "ec-latch": 409,
  "missing-dep": 422,
  "missing-headers": 422,
  "no-nvidia": 409,
  "no-cpufreq": 409,
};

function redactSecrets(text, secrets) {
  let out = String(text || "");
  for (const s of secrets) {
    if (typeof s === "string" && s.length > 0) {
      out = out.replaceAll(s, "[redacted]");
    }
  }
  return out;
}

export function registerSparkBreezeRoutes(
  app,
  {
    registry,
    recordEvent = () => {},
    onChanged = async () => {},
    allowChange,
    rejectLimited,
    allowRead = () => true,
    allowPlainPassword = () => false,
    run = runProgram,
    probe = (spark) => new SparkBreezeProbe(spark).probe(),
  }
) {
  const guard = new SudoPasswordGuard();
  const running = new Set();

  const pwFlags = (req) => ({
    passwordAllowed: passwordAllowed(req, allowPlainPassword()),
    plainPasswordAllowed: allowPlainPassword() === true,
  });

  app.get("/api/sparks/:id/sparkbreeze/install", (req, res) => {
    if (!registry.getSpark(req.params.id)) return res.status(404).json({ error: "Spark not found" });
    res.json(pwFlags(req));
  });

  app.get("/api/sparks/:id/sparkbreeze/status", async (req, res) => {
    if (!allowRead(req)) return rejectLimited(res, "Too many requests");
    const spark = registry.getSpark(req.params.id);
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    const unsupported = sparkBreezeUnsupportedReason(spark);
    if (unsupported) {
      return res.json({ supported: false, reason: unsupported, installed: null, status: null, ...pwFlags(req) });
    }
    try {
      const status = await probe(spark);
      const installed = status?.available
        ? Boolean(status.daemonUnit?.present || status.moduleUnit?.present || status.owner != null)
        : null;
      res.json({ supported: true, installed, status, ...pwFlags(req) });
    } catch {
      res.json({ supported: true, installed: null, status: null, ...pwFlags(req) });
    }
  });

  async function runGuardedAction(req, res, { timeoutMs = 45_000, requireMonitoring = false, build }) {
    if (!allowChange(req)) return rejectLimited(res, "Too many requests");
    const spark = registry.getSpark(req.params.id);
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    const unsupported = sparkBreezeUnsupportedReason(spark);
    if (unsupported) return res.status(400).json({ error: unsupported });
    if (requireMonitoring && !spark.sparkbreezeMonitoring) {
      return res.status(400).json({ error: "Enable SparkBreeze monitoring before installing" });
    }

    let sudoPassword;
    let mokPassword;
    try {
      sudoPassword = parseSudoPassword(req.body?.sudoPassword);
      mokPassword = parseMokPassword(req.body?.mokPassword);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    if ((sudoPassword || mokPassword) && !passwordAllowed(req, allowPlainPassword())) {
      return res.status(400).json({
        error: "Passwords require HTTPS, a local connection, or the plain HTTP password setting",
      });
    }
    if (sudoPassword && guard.lockedForSeconds(spark)) {
      return res.status(429).json({ error: "Too many wrong sudo passwords; try again later" });
    }
    if (running.has(spark.id)) {
      return res.status(409).json({ error: "Another SparkBreeze action is already running on this unit" });
    }

    let programSpec;
    try {
      programSpec = build(spark);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }

    const input = packSecretEnvelope(sudoPassword, mokPassword);
    running.add(spark.id);
    try {
      const rawOut = await run(spark, programSpec.program, {
        timeoutMs,
        maxBuffer: 1024 * 1024,
        ...(input ? { input } : {}),
      });
      const parsed = parseKeyValueOutput(rawOut);
      if (parsed.RESULT !== "ok") {
        if (sudoPassword && parsed.CODE === "bad-password") guard.note(spark, true);
        const status = CODE_HTTP_STATUS[parsed.CODE] ?? 502;
        return res.status(status).json({
          error: redactSecrets(parsed.MSG || "SparkBreeze action failed", [sudoPassword, mokPassword, input]),
          code: parsed.CODE || undefined,
          ...(parsed.MOK_FP ? { mokFingerprint: parsed.MOK_FP } : {}),
        });
      }
      if (sudoPassword) guard.note(spark, false);
      await programSpec.onSuccess(parsed);
    } catch (err) {
      const message = redactSecrets(err?.message || err, [sudoPassword, mokPassword, input]);
      if (sudoPassword && message.includes("sudo password was rejected")) guard.note(spark, true);
      res.status(502).json({ error: `SparkBreeze action failed: ${message.slice(0, 1600)}` });
    } finally {
      running.delete(spark.id);
    }
  }

  app.post("/api/sparks/:id/sparkbreeze/install", async (req, res) => {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: "Installation confirmation required" });
    }
    return runGuardedAction(req, res, {
      timeoutMs: 300_000,
      requireMonitoring: true,
      build: (spark) => ({
        program: INSTALL_PROGRAM,
        onSuccess: async (parsed) => {
          const mode = parsed.MODE === "mok-staged" ? "mok-staged" : "live";
          const mokFingerprint = parsed.MOK_FP || null;
          recordEvent({
            type: "sparkbreeze.install",
            severity: mode === "live" ? "success" : "info",
            sparkId: spark.id,
            sparkName: spark.name,
            message:
              mode === "live"
                ? `SparkBreeze v${SPARKBREEZE_VERSION} installed and activated on ${spark.name || spark.id}`
                : `SparkBreeze v${SPARKBREEZE_VERSION} staged on ${spark.name || spark.id} (reboot to enroll UEFI MOK ${mokFingerprint || ""})`.trim(),
          });
          await onChanged(spark.id);
          res.json({ success: true, mode, mokFingerprint });
        },
      }),
    });
  });

  app.post("/api/sparks/:id/sparkbreeze/service", async (req, res) => {
    return runGuardedAction(req, res, {
      timeoutMs: 45_000,
      build: (spark) => {
        const action = req.body?.action;
        const program = buildServiceProgram(action);
        return {
          program,
          onSuccess: async (parsed) => {
            const state = parsed.STATE || (action === "stop" ? "stopped" : "active");
            recordEvent({
              type: "sparkbreeze.service",
              severity: "info",
              sparkId: spark.id,
              sparkName: spark.name,
              message:
                action === "stop"
                  ? `SparkBreeze paused on ${spark.name || spark.id} (returned to factory stock EC curve)`
                  : `SparkBreeze ${action === "restart" ? "restarted" : "started"} on ${spark.name || spark.id}`,
            });
            await onChanged(spark.id);
            res.json({ success: true, state });
          },
        };
      },
    });
  });

  app.put("/api/sparks/:id/sparkbreeze/clock-caps", async (req, res) => {
    return runGuardedAction(req, res, {
      timeoutMs: 45_000,
      build: (spark) => {
        const persist = req.body?.persist === true;
        const program = buildClockCapsProgram("apply", { persist });
        return {
          program,
          onSuccess: async () => {
            recordEvent({
              type: "sparkbreeze.clock-caps",
              severity: "info",
              sparkId: spark.id,
              sparkName: spark.name,
              message: `Applied GB10 efficiency clock caps (3.3 GHz CPU / 2.3 GHz GPU${persist ? ", persistent" : ""}) on ${spark.name || spark.id}`,
            });
            await onChanged(spark.id);
            res.json({ success: true, applied: true, persist });
          },
        };
      },
    });
  });

  app.delete("/api/sparks/:id/sparkbreeze/clock-caps", async (req, res) => {
    return runGuardedAction(req, res, {
      timeoutMs: 45_000,
      build: (spark) => {
        const program = buildClockCapsProgram("reset");
        return {
          program,
          onSuccess: async () => {
            recordEvent({
              type: "sparkbreeze.clock-caps",
              severity: "info",
              sparkId: spark.id,
              sparkName: spark.name,
              message: `Reset GB10 efficiency clock caps to hardware defaults on ${spark.name || spark.id}`,
            });
            await onChanged(spark.id);
            res.json({ success: true, applied: false, persist: false });
          },
        };
      },
    });
  });
}
