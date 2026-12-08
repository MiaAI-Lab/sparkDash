#!/usr/bin/env python3
"""sparkDash Mac node agent.

A small, dependency-light collector that turns an Apple Silicon Mac into a
sparkDash node: system vitals plus an honest picture of which local model
runtime, if any, is actually serving.

Design rules this file lives by
  * stdlib first. `psutil` is used when present (per-core CPU, interface
    addresses) and never required, so the agent runs on a stock macOS python3.
  * no invented numbers. Anything macOS only hands to root (`powermetrics`
    for GPU/ANE/CPU power, die temperature when the process is elevated) is
    reported in `unavailable` with a reason instead of being guessed or zeroed.
    An ordinary user still reports temperature unavailable plus pmset thermal
    pressure. Every external command has a hard timeout so one stuck probe
    cannot wedge /metrics.
  * data-driven runtime detection. Which engines exist, their ports, how to
    recognise them, and how to read the served model out of argv all come from
    the runtime inventory JSON (default: runtimes.json next to this file).
    Unknown listeners show up as `other-runtime` with their command basename.

Usage
  sparkdash_mac_agent.py --once                     # one JSON snapshot to stdout
  sparkdash_mac_agent.py --serve --port 8790        # HTTP: /metrics, /health, /control
  sparkdash_mac_agent.py --once --config my.json    # custom runtime inventory

/control is opt-in. It is refused until SPARKDASH_MAC_CONTROL_TOKEN is set,
and it never runs a start or stop command except on POST. /metrics is unchanged.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import pwd
import re
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

AGENT_VERSION = "1.0.0"
SCHEMA = "sparkdash.mac-agent/1"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8790
DEFAULT_INVENTORY = Path(__file__).resolve().with_name("runtimes.json")
DEFAULT_CONTROL = Path(__file__).resolve().with_name("control.json")
CONTROL_SCHEMA = "sparkdash.mac-control/1"

SAMPLE_TTL_S = 2.0            # share one sample across close-together requests
BATTERY_SAMPLE_TTL_S = 6.0    # stretch poll cache when running on MacBook battery
BATTERY_CHECK_TTL_S = 30.0    # re-check AC vs battery state at most twice a minute
NETWORK_PROBE_INTERVAL_S = 1.0   # background interface counters (fallback when native unavailable)
NETWORK_COUNTER_MAX_AGE_S = 5.0  # probe counters older than this yield to an inline read
DEFAULT_IFACE_TTL_S = 5.0        # short TTL so Wi-Fi/Ethernet/VPN switches propagate promptly
REACHABILITY_TTL_S = 30.0        # avoid waking Wi-Fi radio every 2s for 1.1.1.1 / 8.8.8.8
THERMAL_TTL_S = 20.0             # pmset -g therm reports historical warning events
RUNTIMES_TTL_S = 10.0            # ps + lsof runtime inventory cache in --serve /metrics
POWERMETRICS_TTL_S = 4.0         # bound expensive powermetrics cold starts on AC
POWERMETRICS_BATTERY_TTL_S = 8.0 # cap battery powermetrics age well below dashboard staleness gate
DISK_STATS_TTL_S = 4.0           # storage polls every 5s; avoid running df+ioreg every 2s
GPU_MEM_TTL_S = 4.0              # ioreg IOAccelerator cache
BATTERY_TTL_MULTIPLIER = 2.5     # stretch slow-probe TTLs further when on battery
CMD_TIMEOUT_S = 4.0
MAX_CMD_TIMEOUT_S = 8.0    # one probe may be slow; it may not be unbounded
COLLECT_DEADLINE_S = 12.0  # /metrics must answer even if a probe ignores its timeout
MB = 1024 * 1024

# Cheap reachability probes: TCP connect only, no DNS, no external service
# assumptions beyond "can this Mac leave the link".
REACHABILITY_PROBES = (("1.1.1.1", 53), ("8.8.8.8", 53))

POWERMETRICS_CMD = [
    "powermetrics", "-n", "1", "-i", "250",
    "--samplers", "gpu_power,cpu_power,thermal",
]


# ─── small helpers ───────────────────────────────────────────────────────────

def _bounded_timeout(timeout: float | None) -> float:
    """Default missing or invalid timeouts and cap oversized values."""
    try:
        value = float(CMD_TIMEOUT_S if timeout is None else timeout)
    except (TypeError, ValueError):
        value = CMD_TIMEOUT_S
    if value != value or value <= 0:  # NaN or non-positive
        value = CMD_TIMEOUT_S
    return min(value, MAX_CMD_TIMEOUT_S)


def _kill_command(proc: subprocess.Popen) -> None:
    """Kill the command and anything it spawned. Do not wait here."""
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, ProcessLookupError):
        try:
            proc.kill()
        except (OSError, ProcessLookupError):
            pass


def _abandon(proc: subprocess.Popen) -> None:
    """Reap briefly, then drop the pipes. A stuck child must not block the caller."""
    try:
        proc.communicate(timeout=0.2)
    except (OSError, subprocess.SubprocessError):
        for stream in (proc.stdout, proc.stderr, proc.stdin):
            if stream is None:
                continue
            try:
                stream.close()
            except OSError:
                pass


def run(cmd: list[str], timeout: float | None = CMD_TIMEOUT_S, *, strict: bool = False, allowed_codes: tuple[int, ...] = (0,)) -> str:
    """Run a bounded command; return stdout or an empty failure sentinel by default.

    Strict inventory probes raise on failure so unknown process state cannot
    be mistaken for an empty inventory.

    The timeout is a hard bound: the process group is killed, and a child that
    does not reap (a stuck `df`, a `top` with no tty) is abandoned. One probe
    cannot wedge the metrics handler.
    """
    limit = _bounded_timeout(timeout)
    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE if strict else subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            text=True,
            start_new_session=True,
        )
    except (OSError, ValueError) as exc:
        if strict:
            raise RuntimeError(f"{cmd[0]} probe could not start") from exc
        return ""
    try:
        stdout, stderr = proc.communicate(timeout=limit)
        if strict and (proc.returncode not in allowed_codes or (proc.returncode != 0 and stderr)):
            raise RuntimeError(f"{cmd[0]} probe failed (exit {proc.returncode})")
        return stdout or ""
    except subprocess.TimeoutExpired:
        _kill_command(proc)
        _abandon(proc)
        if strict:
            raise RuntimeError(f"{cmd[0]} probe timed out")
        return ""
    except (OSError, subprocess.SubprocessError):
        _kill_command(proc)
        _abandon(proc)
        if strict:
            raise RuntimeError(f"{cmd[0]} probe failed")
        return ""


_DEFAULT_RUN = run

# ─── native macOS ctypes probes (zero fork+exec, pure stdlib) ────────────────

_SYSCTL_STRING_KEYS = frozenset({
    "hw.model",
    "machdep.cpu.brand_string",
    "kern.osproductversion",
})
_SYSCTL_INT_KEYS = frozenset({
    "hw.ncpu",
    "hw.memsize",
    "hw.pagesize",
    "hw.perflevel0.physicalcpu",
    "hw.perflevel1.physicalcpu",
    "vm.page_pageable_internal_count",
    "vm.page_pageable_external_count",
    "vm.page_free_count",
    "vm.page_wired_count",
    "vm.page_purgeable_count",
    "kern.memorystatus_vm_pressure_level",
})
_SYSCTL_UNSIGNED_KEYS = frozenset({
    "hw.memsize",
    "vm.page_pageable_internal_count",
    "vm.page_pageable_external_count",
    "vm.page_free_count",
    "vm.page_wired_count",
    "vm.page_purgeable_count",
})


class _NativeMac:
    """In-process macOS kernel/Mach/BSD/IOKit readers via ctypes.

    Eliminates per-poll fork+exec for sysctl, vm_stat, iostat, netstat,
    ipconfig, and battery-power checks while keeping the agent stdlib-only.
    Every method returns None on any error so callers fall back cleanly.
    """

    def __init__(self) -> None:
        import ctypes
        import struct

        self._ctypes = ctypes
        self._struct = struct
        self._libc = ctypes.CDLL("/usr/lib/libSystem.dylib")
        libc = self._libc

        libc.sysctlbyname.argtypes = [
            ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
            ctypes.c_void_p, ctypes.c_size_t,
        ]
        libc.sysctlbyname.restype = ctypes.c_int

        libc.sysctl.argtypes = [
            ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t,
        ]
        libc.sysctl.restype = ctypes.c_int

        libc.mach_host_self.restype = ctypes.c_uint
        libc.mach_task_self.restype = ctypes.c_uint

        libc.host_processor_info.argtypes = [
            ctypes.c_uint, ctypes.c_int, ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.POINTER(ctypes.c_int)), ctypes.POINTER(ctypes.c_uint),
        ]
        libc.host_processor_info.restype = ctypes.c_int

        libc.vm_deallocate.argtypes = [ctypes.c_uint, ctypes.c_void_p, ctypes.c_size_t]
        libc.vm_deallocate.restype = ctypes.c_int

        libc.host_statistics64.argtypes = [
            ctypes.c_uint, ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint),
        ]
        libc.host_statistics64.restype = ctypes.c_int

        class _VmStat64(ctypes.Structure):
            _fields_ = [
                ("free_count", ctypes.c_uint32),
                ("active_count", ctypes.c_uint32),
                ("inactive_count", ctypes.c_uint32),
                ("wire_count", ctypes.c_uint32),
                ("zero_fill_count", ctypes.c_uint64),
                ("reactivations", ctypes.c_uint64),
                ("pageins", ctypes.c_uint64),
                ("pageouts", ctypes.c_uint64),
                ("faults", ctypes.c_uint64),
                ("cow_faults", ctypes.c_uint64),
                ("lookups", ctypes.c_uint64),
                ("hits", ctypes.c_uint64),
                ("purges", ctypes.c_uint64),
                ("purgeable_count", ctypes.c_uint32),
                ("speculative_count", ctypes.c_uint32),
                ("decompressions", ctypes.c_uint64),
                ("compressions", ctypes.c_uint64),
                ("swapins", ctypes.c_uint64),
                ("swapouts", ctypes.c_uint64),
                ("compressor_page_count", ctypes.c_uint32),
                ("throttled_count", ctypes.c_uint32),
                ("external_page_count", ctypes.c_uint32),
                ("internal_page_count", ctypes.c_uint32),
                ("total_uncompressed_pages_in_compressor", ctypes.c_uint64),
            ]

        class _IfData64(ctypes.Structure):
            _fields_ = [
                ("ifi_type", ctypes.c_uint8), ("ifi_typelen", ctypes.c_uint8),
                ("ifi_physical", ctypes.c_uint8), ("ifi_addrlen", ctypes.c_uint8),
                ("ifi_hdrlen", ctypes.c_uint8), ("ifi_recvquota", ctypes.c_uint8),
                ("ifi_xmitquota", ctypes.c_uint8), ("ifi_unused1", ctypes.c_uint8),
                ("ifi_mtu", ctypes.c_uint32), ("ifi_metric", ctypes.c_uint32),
                ("ifi_baudrate", ctypes.c_uint64),
                ("ifi_ipackets", ctypes.c_uint64), ("ifi_ierrors", ctypes.c_uint64),
                ("ifi_opackets", ctypes.c_uint64), ("ifi_oerrors", ctypes.c_uint64),
                ("ifi_collisions", ctypes.c_uint64),
                ("ifi_ibytes", ctypes.c_uint64), ("ifi_obytes", ctypes.c_uint64),
                ("ifi_imcasts", ctypes.c_uint64), ("ifi_omcasts", ctypes.c_uint64),
                ("ifi_iqdrops", ctypes.c_uint64), ("ifi_noproto", ctypes.c_uint64),
                ("ifi_recvtiming", ctypes.c_uint32), ("ifi_xmittiming", ctypes.c_uint32),
                ("ifi_lastchange_sec", ctypes.c_int32), ("ifi_lastchange_usec", ctypes.c_int32),
            ]

        class _IfMsghdr2(ctypes.Structure):
            _fields_ = [
                ("ifm_msglen", ctypes.c_uint16), ("ifm_version", ctypes.c_uint8),
                ("ifm_type", ctypes.c_uint8), ("ifm_addrs", ctypes.c_int32),
                ("ifm_flags", ctypes.c_int32), ("ifm_index", ctypes.c_uint16),
                ("_pad", ctypes.c_uint16), ("ifm_snd_len", ctypes.c_int32),
                ("ifm_snd_maxlen", ctypes.c_int32), ("ifm_snd_drops", ctypes.c_int32),
                ("ifm_timer", ctypes.c_int32), ("ifm_data", _IfData64),
            ]

        class _Sockaddr(ctypes.Structure):
            _fields_ = [
                ("sa_len", ctypes.c_uint8), ("sa_family", ctypes.c_uint8),
                ("sa_data", ctypes.c_uint8 * 14),
            ]

        class _Ifaddrs(ctypes.Structure):
            pass

        _Ifaddrs._fields_ = [
            ("ifa_next", ctypes.POINTER(_Ifaddrs)),
            ("ifa_name", ctypes.c_char_p),
            ("ifa_flags", ctypes.c_uint),
            ("ifa_addr", ctypes.POINTER(_Sockaddr)),
            ("ifa_netmask", ctypes.POINTER(_Sockaddr)),
            ("ifa_dstaddr", ctypes.POINTER(_Sockaddr)),
            ("ifa_data", ctypes.c_void_p),
        ]

        libc.getifaddrs.argtypes = [ctypes.POINTER(ctypes.POINTER(_Ifaddrs))]
        libc.getifaddrs.restype = ctypes.c_int
        libc.freeifaddrs.argtypes = [ctypes.POINTER(_Ifaddrs)]

        self._VmStat64 = _VmStat64
        self._IfMsghdr2 = _IfMsghdr2
        self._Ifaddrs = _Ifaddrs
        self._page_size = int(os.sysconf("SC_PAGE_SIZE")) if hasattr(os, "sysconf") else 16384
        # Acquire Mach host/task ports once for the singleton's lifetime so
        # repeated vm_stat()/cpu_ticks() calls never leak send-right references.
        self._host_port = int(libc.mach_host_self())
        self._task_port = int(libc.mach_task_self())

        # Optional IOKit / CoreFoundation for AC vs Battery power source check.
        self._iokit = None
        self._cf = None
        try:
            iokit = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")
            cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
            iokit.IOPSCopyPowerSourcesInfo.restype = ctypes.c_void_p
            iokit.IOPSGetProvidingPowerSourceType.argtypes = [ctypes.c_void_p]
            iokit.IOPSGetProvidingPowerSourceType.restype = ctypes.c_void_p
            cf.CFStringGetCString.argtypes = [
                ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32,
            ]
            cf.CFStringGetCString.restype = ctypes.c_bool
            cf.CFRelease.argtypes = [ctypes.c_void_p]
            self._iokit = iokit
            self._cf = cf
        except OSError:
            pass

    def sysctl_bytes(self, name: str) -> bytes | None:
        ctypes = self._ctypes
        size = ctypes.c_size_t(0)
        bname = name.encode("ascii")
        if self._libc.sysctlbyname(bname, None, ctypes.byref(size), None, 0) != 0 or size.value == 0:
            return None
        buf = ctypes.create_string_buffer(size.value)
        if self._libc.sysctlbyname(bname, buf, ctypes.byref(size), None, 0) != 0:
            return None
        return buf.raw[:size.value]

    def sysctl_read_map(self, names: list[str]) -> tuple[dict[str, str], list[str]]:
        out: dict[str, str] = {}
        missing: list[str] = []
        struct = self._struct
        for name in names:
            if name in _SYSCTL_STRING_KEYS:
                raw = self.sysctl_bytes(name)
                if raw is not None:
                    out[name] = raw.rstrip(b"\x00").decode("utf-8", "replace")
            elif name in _SYSCTL_INT_KEYS:
                raw = self.sysctl_bytes(name)
                if raw is not None:
                    unsigned = name in _SYSCTL_UNSIGNED_KEYS
                    if len(raw) == 4:
                        out[name] = str(struct.unpack("<I" if unsigned else "<i", raw)[0])
                    elif len(raw) == 8:
                        out[name] = str(struct.unpack("<Q" if unsigned else "<q", raw)[0])
            elif name == "kern.boottime":
                raw = self.sysctl_bytes(name)
                if raw is not None and len(raw) >= 16:
                    sec, usec = struct.unpack("<qq", raw[:16])
                    out[name] = f"{{ sec = {sec}, usec = {usec} }}"
            elif name == "vm.swapusage":
                raw = self.sysctl_bytes(name)
                if raw is not None and len(raw) >= 24:
                    total, avail, used = struct.unpack("<QQQ", raw[:24])
                    out[name] = (
                        f"total = {total / MB:.2f}M  used = {used / MB:.2f}M  "
                        f"free = {avail / MB:.2f}M"
                    )
            else:
                missing.append(name)
        return out, missing

    def vm_stat(self) -> dict[str, int] | None:
        ctypes = self._ctypes
        vm = self._VmStat64()
        count = ctypes.c_uint(ctypes.sizeof(vm) // 4)
        kr = self._libc.host_statistics64(
            self._host_port, 4, ctypes.byref(vm), ctypes.byref(count),
        )
        if kr != 0:
            return None
        return {
            "pageSize": self._page_size,
            "free": int(vm.free_count),
            "active": int(vm.active_count),
            "inactive": int(vm.inactive_count),
            "speculative": int(vm.speculative_count),
            "wired": int(vm.wire_count),
            "compressed": int(vm.compressor_page_count),
            "compressedAvailable": True,
            "purgeable": int(vm.purgeable_count),
            "anonymous": int(vm.internal_page_count),
            "fileBacked": int(vm.external_page_count),
        }

    def cpu_ticks(self) -> list[tuple[int, int, int, int]] | None:
        ctypes = self._ctypes
        ncpu = ctypes.c_uint(0)
        info = ctypes.POINTER(ctypes.c_int)()
        cnt = ctypes.c_uint(0)
        kr = self._libc.host_processor_info(
            self._host_port, 2, ctypes.byref(ncpu), ctypes.byref(info), ctypes.byref(cnt),
        )
        if kr != 0 or ncpu.value == 0:
            return None
        try:
            ticks: list[tuple[int, int, int, int]] = []
            for idx in range(ncpu.value):
                base = idx * 4
                ticks.append((
                    int(info[base]) & 0xFFFFFFFF,
                    int(info[base + 1]) & 0xFFFFFFFF,
                    int(info[base + 2]) & 0xFFFFFFFF,
                    int(info[base + 3]) & 0xFFFFFFFF,
                ))
            return ticks
        finally:
            self._libc.vm_deallocate(
                self._task_port,
                ctypes.cast(info, ctypes.c_void_p),
                cnt.value * ctypes.sizeof(ctypes.c_int),
            )

    def if_counters(self) -> dict[str, dict[str, object]] | None:
        ctypes = self._ctypes
        struct = self._struct
        mib = (ctypes.c_int * 6)(4, 17, 0, 0, 6, 0)  # CTL_NET, PF_ROUTE, 0, 0, NET_RT_IFLIST2, 0
        size = ctypes.c_size_t(0)
        if self._libc.sysctl(mib, 6, None, ctypes.byref(size), None, 0) != 0 or size.value == 0:
            return None
        buf = ctypes.create_string_buffer(size.value)
        if self._libc.sysctl(mib, 6, buf, ctypes.byref(size), None, 0) != 0:
            return None
        raw = buf.raw[:size.value]
        hdr_sz = ctypes.sizeof(self._IfMsghdr2)
        out: dict[str, dict[str, object]] = {}
        off = 0
        while off + 4 <= len(raw):
            msglen, _version, mtype = struct.unpack_from("<HBB", raw, off)
            if msglen <= 0 or off + msglen > len(raw):
                break
            if mtype == 0x12 and msglen >= hdr_sz + 8:  # RTM_IFINFO2
                hdr = self._IfMsghdr2.from_buffer_copy(raw, off)
                sdl_off = off + hdr_sz
                nlen = raw[sdl_off + 5]
                if sdl_off + 8 + nlen <= off + msglen and nlen > 0:
                    name = raw[sdl_off + 8:sdl_off + 8 + nlen].decode("ascii", "replace")
                    out[name] = {
                        "name": name,
                        "rxBytes": int(hdr.ifm_data.ifi_ibytes),
                        "txBytes": int(hdr.ifm_data.ifi_obytes),
                    }
            off += msglen
        return out

    def if_ipv4(self, iface: str) -> str | None:
        ctypes = self._ctypes
        head = ctypes.POINTER(self._Ifaddrs)()
        if self._libc.getifaddrs(ctypes.byref(head)) != 0:
            return None
        try:
            cur = head
            target = iface.encode("ascii", "ignore")
            while cur:
                entry = cur.contents
                if entry.ifa_name == target and entry.ifa_addr:
                    addr = entry.ifa_addr.contents
                    if addr.sa_family == socket.AF_INET:
                        return socket.inet_ntoa(bytes(addr.sa_data[2:6]))
                cur = entry.ifa_next
            return None
        finally:
            self._libc.freeifaddrs(head)

    def is_on_battery(self) -> bool | None:
        if self._iokit is None or self._cf is None:
            return None
        ctypes = self._ctypes
        ps_info = self._iokit.IOPSCopyPowerSourcesInfo()
        if not ps_info:
            return None
        try:
            ps_type = self._iokit.IOPSGetProvidingPowerSourceType(ps_info)
            if not ps_type:
                return None
            buf = ctypes.create_string_buffer(64)
            if not self._cf.CFStringGetCString(ps_type, buf, 64, 0x08000100):
                return None
            return buf.value.decode("utf-8", "replace") == "Battery Power"
        finally:
            self._cf.CFRelease(ps_info)


_NATIVE_LOCK = threading.Lock()
_NATIVE_INSTANCE: _NativeMac | None = None
_NATIVE_TRIED = False


def _get_native() -> _NativeMac | None:
    """Lazy singleton for native macOS ctypes probes; None on non-Darwin or load error."""
    global _NATIVE_INSTANCE, _NATIVE_TRIED
    if sys.platform != "darwin":
        return None
    if _NATIVE_TRIED:
        return _NATIVE_INSTANCE
    with _NATIVE_LOCK:
        if not _NATIVE_TRIED:
            try:
                _NATIVE_INSTANCE = _NativeMac()
            except Exception:
                _NATIVE_INSTANCE = None
            _NATIVE_TRIED = True
    return _NATIVE_INSTANCE


def _can_use_native() -> bool:
    """True on macOS when `run` has not been monkeypatched by tests."""
    return run is _DEFAULT_RUN and _get_native() is not None


def _cpu_percent_from_ticks(
    prev: list[tuple[int, int, int, int]],
    cur: list[tuple[int, int, int, int]],
) -> dict[str, object] | None:
    if not prev or len(prev) != len(cur):
        return None
    per_core: list[float] = []
    for a, b in zip(prev, cur):
        du = (b[0] - a[0]) & 0xFFFFFFFF
        ds = (b[1] - a[1]) & 0xFFFFFFFF
        di = (b[2] - a[2]) & 0xFFFFFFFF
        dn = (b[3] - a[3]) & 0xFFFFFFFF
        total = du + ds + di + dn
        per_core.append(round((du + ds + dn) / total * 100.0, 1) if total > 0 else 0.0)
    return {
        "usagePercent": round(sum(per_core) / len(per_core), 1),
        "perCorePercent": per_core,
        "source": "mach",
    }


def cpu_sample_mach_once(window_s: float = 0.1) -> dict[str, object] | None:
    """One-shot native Mach CPU sample (used in --once mode instead of 1s iostat)."""
    native = _get_native()
    if native is None:
        return None
    t1 = native.cpu_ticks()
    if t1 is None:
        return None
    time.sleep(max(0.05, window_s))
    t2 = native.cpu_ticks()
    if t2 is None:
        return None
    return _cpu_percent_from_ticks(t1, t2)


def is_on_battery() -> bool:
    """True when running on MacBook battery power; False on AC or unknown."""
    native = _get_native()
    if native is None:
        return False
    return bool(native.is_on_battery())


def parse_sysctl(text: str) -> dict[str, str]:
    """`name: value` lines from sysctl into a map (unreadable keys are skipped)."""
    out: dict[str, str] = {}
    for line in str(text or "").splitlines():
        idx = line.find(":")
        if idx <= 0 or "cannot be read" in line:
            continue
        out[line[:idx].strip()] = line[idx + 1:].strip()
    return out


def sysctl_read(names: list[str]) -> dict[str, str]:
    """`sysctl a.b c.d` -> {name: value} for the keys that answered."""
    if not names:
        return {}
    if _can_use_native():
        native = _get_native()
        if native is not None:
            resolved, missing = native.sysctl_read_map(list(names))
            if not missing:
                return resolved
            resolved.update(parse_sysctl(run(["sysctl"] + missing, timeout=2.0)))
            return resolved
    return parse_sysctl(run(["sysctl"] + list(names), timeout=2.0))


def sysctl_one(name: str) -> str | None:
    value = sysctl_read([name]).get(name)
    return value if value not in (None, "") else None


def parse_boot_time(value: str | None) -> int | None:
    """`kern.boottime` -> epoch seconds ("{ sec = 1790650919, usec = ... }")."""
    match = re.search(r"sec\s*=\s*(\d+)", str(value or ""))
    return int(match.group(1)) if match else None


def parse_swap_usage(value: str | None) -> dict[str, int]:
    """`vm.swapusage` -> {total, used, free} in MB."""
    text = str(value or "")

    def grab(key: str) -> int:
        match = re.search(rf"{key}\s*=\s*([\d.]+)([KMG])", text)
        if not match:
            return 0
        number = float(match.group(1))
        scale = match.group(2)
        if scale == "G":
            number *= 1024
        elif scale == "K":
            number /= 1024
        return int(round(number))

    return {"total": grab("total"), "used": grab("used"), "free": grab("free")}


def parse_vm_stat(text: str) -> dict[str, int]:
    """`vm_stat` -> page counts plus the page size in bytes."""
    size_match = re.search(r"page size of (\d+) bytes", text)
    page_size = int(size_match.group(1)) if size_match else 16384

    def pages(label: str) -> int:
        match = re.search(rf"{label}:\s+(\d+)", text)
        return int(match.group(1)) if match else 0

    return {
        "pageSize": page_size,
        "free": pages("Pages free"),
        "active": pages("Pages active"),
        "inactive": pages("Pages inactive"),
        "speculative": pages("Pages speculative"),
        "wired": pages("Pages wired down"),
        "compressed": pages("Pages occupied by compressor"),
        "compressedAvailable": bool(re.search(r"Pages occupied by compressor:\s+\d+", text)),
        "purgeable": pages("Pages purgeable"),
        "anonymous": pages("Anonymous pages"),
        "fileBacked": pages("File-backed pages"),
    }


def parse_gpu_in_use_bytes(text: str) -> int | None:
    """Bytes of unified memory the GPU driver holds: the sum of every
    `"In use system memory"=N` in `ioreg -c IOAccelerator`; None when absent."""
    values = re.findall(r'"In use system memory"=(\d+)', text or "")
    return sum(int(v) for v in values) if values else None


def gpu_in_use_bytes() -> int | None:
    return parse_gpu_in_use_bytes(run(["/usr/sbin/ioreg", "-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"], timeout=3.0))


def gpu_share_mb(gpu_bytes: int | None, used_mb: float) -> int | None:
    """The GPU's share of memory in use (MiB), as SystemCollector.macGpuUsedMB:
    None when unread or implausible (at or above the whole pool's use)."""
    if gpu_bytes is None or not used_mb or used_mb <= 0:
        return None
    mb = int(round(gpu_bytes / MB))
    return None if mb > used_mb else mb


def unified_memory(vm: dict[str, int], memsize_bytes: int, counters: dict[str, str] | None = None,
                   gpu_bytes: int | None = None) -> dict[str, object]:
    """RAM in MiB, native pressure, and optional disjoint physical page slices.

    Direct kernel counters define physical use when available. Otherwise retain
    the legacy anonymous/wired/compressor usage estimate without inventing slices.
    `gpuUsed` is the GPU driver's own figure (`gpu_bytes`), not wired memory:
    wired also holds the kernel's and drivers' pages, several GiB on an idle Mac.
    Without a plausible driver figure the pool stays unsplit (`gpuUsed` 0).
    """
    def to_mb(count: int) -> int:
        return int(round(count * vm["pageSize"] / MB))

    total = int(round((memsize_bytes or 0) / MB))
    if vm["anonymous"] > 0:
        app_pages = max(0, vm["anonymous"] - vm["purgeable"])
    else:  # older vm_stat without an "Anonymous pages" line: fall back to active
        app_pages = vm["active"]
    used = min(total or float("inf"), to_mb(vm["wired"] + app_pages + vm["compressed"]))
    available = max(0, total - used)
    percentage = int(round(used / total * 100)) if total > 0 else 0
    counters = counters or {}
    pressure = {"1": "normal", "2": "warning", "4": "critical"}.get(counters.get("kern.memorystatus_vm_pressure_level"), "unknown")
    oom_risk = {"normal": "low", "warning": "medium", "critical": "high"}.get(pressure)
    physical = None
    keys = ["vm.page_pageable_internal_count", "vm.page_pageable_external_count", "vm.page_free_count", "vm.page_wired_count", "vm.page_purgeable_count"]
    if total > 0 and vm.get("compressedAvailable") and all(re.fullmatch(r"\d+", counters.get(key, "")) for key in keys):
        internal, external, free_pages, wired_pages, purgeable = (int(counters[key]) for key in keys)
        physical = {
            "apps": (internal - purgeable) * vm["pageSize"] / MB,
            "wired": wired_pages * vm["pageSize"] / MB,
            "compressed": vm["compressed"] * vm["pageSize"] / MB,
            "cached": (external + purgeable) * vm["pageSize"] / MB,
            "free": free_pages * vm["pageSize"] / MB,
        }
        physical["other"] = total - sum(physical.values())
        if min(physical.values()) < 0:
            physical = None
        else:
            available = int(round(physical["cached"] + physical["free"]))
            used = total - available
            percentage = int(round(used / total * 100))
    gpu_used = gpu_share_mb(gpu_bytes, used) or 0
    cpu_used = int(used) - gpu_used
    return {
        "total": total,
        "gpuUsed": gpu_used,
        "cpuUsed": cpu_used,
        "used": int(used),
        "available": available,
        "percentage": percentage,
        "oomRisk": oom_risk,
        "memoryPressure": pressure,
        "physical": physical,
    }


def cpu_sample_psutil() -> dict[str, object] | None:
    """Instantaneous CPU busy percentages from psutil (optional dependency)."""
    try:
        import psutil
    except ImportError:
        return None
    try:
        per_core = list(psutil.cpu_percent(interval=0.25, percpu=True))
    except (OSError, ValueError):
        return None
    if not per_core:
        return None
    return {
        "usagePercent": round(sum(per_core) / len(per_core), 1),
        "perCorePercent": per_core,
        "source": "psutil",
    }


def cpu_sample_top(seconds: int = 1) -> dict[str, object] | None:
    """CPU busy percentage from `top` — a last resort, kept for machines where iostat differs.

    macOS `top` blocks forever when sampled from a pipe with no controlling
    terminal (launchd, SSH, a subprocess pipe), so it is tried last and given a
    short timeout. `-s` only accepts whole seconds, and the first sample
    averages since boot, so the second sample is the meaningful one.
    """
    text = run(["top", "-l", "2", "-n", "0", "-s", str(int(seconds))],
               timeout=seconds + 2)
    lines = [ln for ln in text.splitlines() if "CPU usage" in ln]
    if not lines:
        return None
    match = re.search(r"([\d.]+)%\s+idle", lines[-1])
    if not match:
        return None
    return {
        "usagePercent": max(0.0, min(100.0, round(100.0 - float(match.group(1)), 1))),
        "perCorePercent": None,
        "source": "top",
    }


def cpu_sample_iostat(seconds: int = 1) -> dict[str, object] | None:
    """Instantaneous CPU busy percentage from `iostat -w 1 -c 2`.

    iostat is the stock-macOS choice here: unlike `top` it needs no controlling
    terminal, so it behaves the same from launchd, SSH, and a pipe. The first
    sample averages since boot, so the second sample is the one that is read.
    """
    text = run(["iostat", "-w", str(int(seconds)), "-c", "2"], timeout=seconds + CMD_TIMEOUT_S)
    lines = [ln for ln in text.splitlines() if ln.strip()]
    header = next((ln for ln in lines if re.search(r"\bus\b.*\bsy\b.*\bid\b", ln)), None)
    if header is None:
        return None
    tokens = header.split()
    idx = {name: tokens.index(name) for name in ("us", "sy", "id")}
    rows = [row.split() for row in lines[lines.index(header) + 1:]]
    rows = [row for row in rows if len(row) > idx["id"] and re.fullmatch(r"\d+", row[idx["id"]])]
    if not rows:
        return None
    idle = float(rows[-1][idx["id"]])
    return {
        "usagePercent": max(0.0, min(100.0, round(100.0 - idle, 1))),
        "perCorePercent": None,
        "source": "iostat",
    }


_DEFAULT_CPU_PSUTIL = cpu_sample_psutil
_DEFAULT_CPU_IOSTAT = cpu_sample_iostat
_DEFAULT_CPU_TOP = cpu_sample_top


class CpuProbe:
    """Provides recent CPU utilization with zero background wakeups on native macOS.

    On macOS, `start()` captures an initial Mach `host_processor_info` tick
    snapshot and serves subsequent `sample()` calls on demand in <0.1 ms by
    diffing kernel ticks (giving both total and per-core utilization without
    spawning `iostat` or a background polling thread). Falls back to the
    background `psutil`/`iostat`/`top` loop only when Mach ticks are unavailable.
    """

    def __init__(self, interval: float = SAMPLE_TTL_S):
        self._interval = max(1.0, interval)
        self._lock = threading.Lock()
        self._sample: dict[str, object] | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._native = False
        self._prev_ticks: list[tuple[int, int, int, int]] | None = None
        self._prev_at = 0.0

    def start(self) -> None:
        if self._thread is not None or self._native:
            return
        if _can_use_native():
            native = _get_native()
            ticks = native.cpu_ticks() if native is not None else None
            if ticks:
                with self._lock:
                    self._native = True
                    self._prev_ticks = ticks
                    self._prev_at = time.monotonic()
                return
        self._thread = threading.Thread(target=self._loop, name="cpu-probe", daemon=True)
        self._thread.start()

    def _loop(self) -> None:
        while not self._stop.wait(self._interval):
            self._refresh()

    def _sample_native(self) -> dict[str, object] | None:
        native = _get_native()
        if native is None:
            return None
        now = time.monotonic()
        with self._lock:
            prev = self._prev_ticks
            prev_at = self._prev_at
            cached = self._sample
        if prev is not None and cached is not None and (now - prev_at) < 0.05:
            return cached
        if prev is None:
            prev = native.cpu_ticks()
            if not prev:
                return None
            time.sleep(0.05)
        elif (now - prev_at) < 0.05:
            time.sleep(0.05 - (now - prev_at))
        cur = native.cpu_ticks()
        if not cur:
            return None
        sample = _cpu_percent_from_ticks(prev, cur)
        with self._lock:
            self._prev_ticks = cur
            self._prev_at = time.monotonic()
            if sample is not None:
                self._sample = sample
        return sample

    def _refresh(self) -> None:
        if self._native and _can_use_native():
            sample = self._sample_native()
        else:
            sample = cpu_sample_psutil() or cpu_sample_iostat() or cpu_sample_top()
        # A fresh whole-agent response must not re-stamp an old CPU value.
        with self._lock:
            self._sample = sample

    def sample(self) -> dict[str, object] | None:
        if self._native and _can_use_native():
            return self._sample_native()
        with self._lock:
            if self._sample is not None:
                return self._sample
        sample = cpu_sample_psutil() or cpu_sample_iostat() or cpu_sample_top()
        if sample is not None:
            with self._lock:
                self._sample = sample
        return sample

    def stop(self) -> None:
        self._stop.set()


class NetworkProbe:
    """Provides fresh 64-bit interface byte counters with zero idle wakeups.

    On macOS, `start()` switches to on-demand `sysctl(NET_RT_IFLIST2)` reads
    (<0.1 ms, zero subprocesses, zero background thread) so every `/metrics`
    response carries advancing byte counters even on serve-stale paths without
    waking the CPU while idle. Falls back to the background `netstat -ib` loop
    only when native sysctl counters are unavailable.
    """

    def __init__(self, interval: float = NETWORK_PROBE_INTERVAL_S):
        self._interval = max(0.5, interval)
        self._lock = threading.Lock()
        self._counters: dict[str, object] | None = None
        self._iface: str | None = None
        self._at = 0.0
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._native = False

    def start(self) -> None:
        if self._thread is not None or self._native:
            return
        if _can_use_native():
            native = _get_native()
            if native is not None and native.if_counters() is not None:
                self._native = True
                return
        self._thread = threading.Thread(target=self._loop, name="network-probe", daemon=True)
        self._thread.start()

    def _loop(self) -> None:
        while not self._stop.wait(self._interval):
            try:
                self._refresh()
            except Exception:
                continue  # a failed read keeps the last counters; the age guard decides freshness

    def _refresh(self) -> None:
        iface = default_interface()
        if not iface:
            return
        counters = None
        if _can_use_native():
            native = _get_native()
            table = native.if_counters() if native is not None else None
            counters = table.get(iface) if table else None
        if counters is None:
            counters = parse_netstat_bytes(run(["netstat", "-ib", "-I", iface], timeout=3.0))
        if counters is None:
            return
        with self._lock:
            self._counters = counters
            self._iface = iface
            self._at = time.monotonic()

    def counters_for(self, iface: str | None,
                     max_age: float = NETWORK_COUNTER_MAX_AGE_S) -> dict[str, object] | None:
        """Counters sampled for `iface`, or None when absent, stale, or for another link."""
        if not iface:
            return None
        if self._native and _can_use_native():
            native = _get_native()
            table = native.if_counters() if native is not None else None
            if table is not None:
                return table.get(iface)
        with self._lock:
            counters, probed, at = self._counters, self._iface, self._at
        if counters is None or probed != iface:
            return None
        if time.monotonic() - at > max_age:
            return None
        return counters

    def stop(self) -> None:
        self._stop.set()



_LAST_DISK_IO: tuple[float, dict[str, tuple[int, int]]] | None = None


def parse_ioreg_disk_bytes(text: str) -> dict[str, tuple[int, int]]:
    """Parse per-device (read_bytes, write_bytes) from `ioreg -r -c IOBlockStorageDriver -k Statistics -l`.

    ioreg prints one `+-o <name> <class ...>` line per node, then that node's
    properties, then its children; the `+-o` column encodes depth. Scoping every
    property to the node it appears under keeps the APFS container Statistics
    sandwiched between them from bleeding into the synthetic media (diskN) and
    volumes (diskNsM) nested inside the physical tree: a device reports its own
    counters, and only a whole-disk IOMedia directly under an IOBlockStorageDriver
    falls back to the driver's raw counters.
    """
    by_dev: dict[str, tuple[int, int]] = {}
    # Open nodes as [+-o column, is IOBlockStorageDriver, BSD Name, Statistics];
    # when a node closes, whatever remains on the stack is its parent.
    stack: list[list] = []

    def close(frame: list) -> None:
        _col, _is_driver, bsd, stats = frame
        if not bsd:
            return
        if stats is not None:
            by_dev[bsd] = stats
            return
        parent = stack[-1] if stack else None
        if parent is not None and parent[1] and parent[3] is not None and re.fullmatch(r"disk\d+", bsd):
            by_dev[bsd] = parent[3]

    for line in (text or "").splitlines():
        if "+-o " in line:
            col = line.index("+-o")
            while stack and stack[-1][0] >= col:
                close(stack.pop())
            stack.append([col, "<class IOBlockStorageDriver," in line, None, None])
            continue
        if not stack:
            continue
        if '"Statistics" =' in line:
            rb = re.search(r'"Bytes(?: read from block device| \(Read\))"=(\d+)', line)
            wb = re.search(r'"Bytes(?: written to block device| \(Write\))"=(\d+)', line)
            if rb and wb:
                stack[-1][3] = (int(rb.group(1)), int(wb.group(1)))
            continue
        m = re.search(r'"BSD Name" = "([^"]+)"', line)
        if m:
            stack[-1][2] = m.group(1)
    while stack:
        close(stack.pop())
    return by_dev


_DF_MOUNT_RE = re.compile(r"^\s*(?:\S+\s+){8}(.+)$")


def _parse_df_mount(line: str) -> tuple[str, list[str], str] | None:
    """Parse one `df -k` / `df -kl` data line into (filesystem, parts, mount)."""
    stripped = line.strip()
    parts = stripped.split()
    if len(parts) < 6:
        return None
    if len(parts) >= 9:
        match = _DF_MOUNT_RE.match(stripped)
        mount = match.group(1) if match else parts[-1]
    else:
        mount = parts[-1]
    if not mount.startswith("/"):
        return None
    return parts[0], parts, mount


def _is_readonly_mount(mount: str) -> bool:
    try:
        return bool(os.statvfs(mount).f_flag & getattr(os, "ST_RDONLY", 1))
    except OSError:
        return False


def _is_timemachine_volume(mount: str) -> bool:
    try:
        return os.path.exists(os.path.join(mount, "Backups.backupdb"))
    except OSError:
        return False


def _is_local_external_volume(
    fsys: str,
    mount: str,
    *,
    exclude_volumes: set[str] | None = None,
    is_readonly=_is_readonly_mount,
    is_timemachine=_is_timemachine_volume,
) -> bool:
    return (
        mount.startswith("/Volumes/")
        and not mount.startswith("/Volumes/.")
        and mount != "/Volumes/Recovery"
        and fsys.startswith("/dev/disk")
        and os.path.normpath(mount) not in (exclude_volumes or set())
        and not is_readonly(mount)
        and not is_timemachine(mount)
    )


def disk_stats() -> list[dict[str, object]]:
    """Mounted volumes in MB from `df -k` (data volume plus mounted /Volumes/*, excluding Recovery/hidden)."""
    global _LAST_DISK_IO
    text = run(["df", "-k"], timeout=3.0)
    ioreg_text = run(["/usr/sbin/ioreg", "-r", "-c", "IOBlockStorageDriver", "-k", "Statistics", "-l"], timeout=3.0)
    io_by_dev = parse_ioreg_disk_bytes(ioreg_text)
    now = time.monotonic()
    prev = _LAST_DISK_IO
    dt = (now - prev[0]) if prev is not None else 0.0
    if io_by_dev:
        _LAST_DISK_IO = (now, io_by_dev)
    rows = [row for row in (_parse_df_mount(line) for line in text.splitlines()[1:]) if row is not None]
    seen_data = any(mount == INTERNAL_VOLUME for _, _, mount in rows)
    disks: list[dict[str, object]] = []
    for fsys, parts, mount in rows:
        if mount == "/" and seen_data:
            continue
        is_data_or_root = mount in ("/", "/System/Volumes/Data")
        is_external = (
            mount.startswith("/Volumes/")
            and mount != "/Volumes/Recovery"
            and not mount.startswith("/Volumes/.")
        )
        if not is_data_or_root and not is_external:
            continue
        try:
            total_mb = int(round(int(parts[1]) / 1024))
            used_mb = int(round(int(parts[2]) / 1024))
            avail_mb = int(round(int(parts[3]) / 1024))
            percentage = int(parts[4].rstrip("%"))
        except ValueError:
            continue
        if total_mb <= 0 or fsys == "devfs":
            continue
        device = fsys.split("/")[-1] or fsys
        io_key = device if device in io_by_dev else None
        if io_key is None:
            # The sealed system root mounts as a snapshot (disk3s1s1) of the System
            # volume (disk3s1); only the snapshot suffix differs.
            base_match = re.match(r"^(disk\d+s\d+)", device)
            if base_match and base_match.group(1) in io_by_dev:
                io_key = base_match.group(1)
        if io_key is None:
            parent_match = re.match(r"^(disk\d+)", device)
            io_key = parent_match.group(1) if parent_match and parent_match.group(1) in io_by_dev else None
        read_speed = 0
        write_speed = 0
        if io_key and prev is not None and dt > 0 and io_key in prev[1]:
            prev_rb, prev_wb = prev[1][io_key]
            cur_rb, cur_wb = io_by_dev[io_key]
            read_speed = max(0, int(round((cur_rb - prev_rb) / dt)))
            write_speed = max(0, int(round((cur_wb - prev_wb) / dt)))
        disks.append({
            "device": device,
            "label": mount,
            "total": total_mb,
            "used": used_mb,
            "available": avail_mb,
            "percentage": percentage,
            "readSpeed": read_speed,
            "writeSpeed": write_speed,
        })
    return disks


# ─── storage categories ──────────────────────────────────────────────────────

# Apple-style storage categories, opt-in via "storageCategories" in the
# runtime inventory JSON or `--storage-categories`. Each category runs `du` over
# well-known directories (plus any configured extraPaths); whatever is not
# measured shows up as the "systemData" residual computed at snapshot time, so an
# unknown layout can never be presented as measured. Directories that TCC hides
# from the agent (no Full Disk Access) come back with "restricted": true.
STORAGE_CATEGORY_SCAN_TTL_S = 14400.0   # 4h baseline on AC; delta trigger catches new files immediately
STORAGE_CATEGORY_BATTERY_TTL_S = 43200.0  # 12h baseline on battery power
STORAGE_CATEGORY_RETRY_S = 60.0         # failed scans retry in a minute instead of a full interval
STORAGE_CATEGORY_DU_TIMEOUT_S = 120.0   # du over a user tree can outlast a normal probe
STORAGE_CATEGORY_DU_BATCH = 256
STORAGE_CATEGORY_DELTA_MB = 128         # rescan a volume when its used space shifts by >= 128 MB
STORAGE_CATEGORY_MIN_RESCAN_S = 60.0    # debounce delta-triggered rescans so downloads don't thrash du
STORAGE_CATEGORY_IDLE_PAUSE_S = 300.0   # pause periodic scans when no /metrics client polled in 5 min
_TASKPOLICY_BIN = "/usr/sbin/taskpolicy"
_NICE_BIN = "/usr/bin/nice"
_BENIGN_DU_STDERR = "Resource deadlock avoided"
_UNSET = object()

STORAGE_CATEGORY_DIRS: dict[str, list[str]] = {
    "applications": ["/Applications", "~/Applications"],
    "developer": ["/Library/Developer", "~/Library/Developer", "~/Developer"],
    "photos": ["~/Pictures"],
    "media": ["~/Music", "~/Movies"],
    "mail": ["~/Library/Mail"],
    "messages": ["~/Library/Messages"],
    "icloudDrive": ["~/Library/Mobile Documents"],
    "iosFiles": ["~/Library/Application Support/MobileSync"],
    "trash": ["~/.Trash"],
}

# Apple defines Documents as "files from your home folder that aren't in
# another category" — a residual of the user's home minus Applications,
# Developer, Library, media folders and Trash, so Desktop, Downloads and
# project trees count in Documents rather than collapsing into a sliver.
STORAGE_CATEGORY_RESIDUALS: dict[str, dict[str, object]] = {
    "documents": {
        "base": "~",
        "exclude": [
            "~/Applications",
            "~/Developer",
            "~/Library",
            "~/Pictures",
            "~/Music",
            "~/Movies",
            "~/.Trash",
        ],
    },
}

# Display order of the segmented bar (systemData is appended by the snapshot).
STORAGE_CATEGORY_ORDER = ("applications", "developer", "documents", "photos", "media",
                          "mail", "messages", "icloudDrive", "iosFiles", "trash")

INTERNAL_VOLUME = "/System/Volumes/Data"


def storage_category_config(inventory: dict[str, object], *, cli_enabled: bool = False) -> dict[str, object] | None:
    """Parse opt-in `storageCategories` settings (boolean or object) from inventory."""
    raw = inventory.get("storageCategories")
    if isinstance(raw, dict):
        if raw.get("enabled") is False and not cli_enabled:
            return None
        home_raw = raw.get("home")
        home = home_raw.strip() if isinstance(home_raw, str) and home_raw.strip() else None
        external_flag = bool(raw.get("externalVolumes", True))
        exclude_volumes = {
            os.path.normpath(v.strip())
            for v in (raw.get("excludeVolumes") or [])
            if isinstance(v, str) and v.strip()
        }
        extra_paths: dict[str, list[str]] = {}
        raw_extra = raw.get("extraPaths")
        if isinstance(raw_extra, dict):
            for key, paths in raw_extra.items():
                if not isinstance(key, str) or not key.strip() or not isinstance(paths, list):
                    continue
                cleaned = [p.strip() for p in paths if isinstance(p, str) and p.strip()]
                if cleaned:
                    extra_paths[key.strip()] = cleaned
        return {
            "home": home,
            "external_volumes": external_flag,
            "exclude_volumes": exclude_volumes,
            "extra_paths": extra_paths,
        }
    if not raw and not cli_enabled:
        return None
    return {
        "home": None,
        "external_volumes": True,
        "exclude_volumes": set(),
        "extra_paths": {},
    }


def console_user_home() -> str | None:
    """Home of the logged-in console user, or None when headless / uid 0."""
    try:
        uid = os.stat("/dev/console").st_uid
        if uid == 0:
            return None
        home = pwd.getpwuid(uid).pw_dir
    except (OSError, KeyError):
        return None
    return home or None


def _resolve_scan_home(configured_home: str | None = None) -> str | None:
    """Target user home for ~ expansion; never fall back to /var/root."""
    if configured_home:
        return configured_home
    if os.geteuid() != 0:
        return os.path.expanduser("~")
    return console_user_home()


def expand_category_path(path: str, home: object = _UNSET) -> str | None:
    """Expand a leading "~" against the resolved scan home (None when unavailable)."""
    if path != "~" and not path.startswith("~/"):
        return path
    resolved_home = _resolve_scan_home() if home is _UNSET else home
    if not isinstance(resolved_home, str) or not resolved_home:
        return None
    base = resolved_home.rstrip("/") or "/"
    if path == "~":
        return base
    return base + path[1:] if base != "/" else path[1:]


def external_volumes(
    df_text: str | None = None,
    *,
    exclude_volumes: set[str] | None = None,
    is_readonly=_is_readonly_mount,
    is_timemachine=_is_timemachine_volume,
) -> list[str]:
    """Local writable external volume mounts from `df -kl`."""
    text = df_text if df_text is not None else run(["df", "-kl"], timeout=3.0)
    mounts: list[str] = []
    for line in str(text or "").splitlines()[1:]:
        parsed = _parse_df_mount(line)
        if parsed is None:
            continue
        fsys, _, mount = parsed
        if _is_local_external_volume(
            fsys,
            mount,
            exclude_volumes=exclude_volumes,
            is_readonly=is_readonly,
            is_timemachine=is_timemachine,
        ):
            mounts.append(mount)
    return mounts


def primary_volume(df_text: str | None = None) -> str:
    """Primary internal volume mount from `df -kl` (/System/Volumes/Data, else /)."""
    text = df_text if df_text is not None else run(["df", "-kl"], timeout=3.0)
    mounts = [row[2] for row in (_parse_df_mount(line) for line in str(text or "").splitlines()[1:]) if row is not None]
    if INTERNAL_VOLUME in mounts:
        return INTERNAL_VOLUME
    if "/" in mounts:
        return "/"
    return INTERNAL_VOLUME


def volume_category_spec(mount: str) -> tuple[dict[str, list[str]], dict[str, dict[str, object]]]:
    """Category registry for one volume.

    The internal volume uses the home-based registry above. External volumes get
    the same categories rooted at the mount point — they are data-driven, so a
    drive without Pictures or Developer simply reports fewer segments, and a
    drive that is not mounted reports none at all. iCloud Drive and iOS files
    are home-only concepts and stay internal-only. macOS keeps a per-volume
    trash in `.Trashes` and root-owned metadata folders in `.Spotlight-V100` etc.
    """
    if mount in (INTERNAL_VOLUME, "/"):
        return STORAGE_CATEGORY_DIRS, STORAGE_CATEGORY_RESIDUALS
    m = mount.rstrip("/") or "/"
    dirs = {
        "applications": [f"{m}/Applications"],
        "developer": [f"{m}/Developer", f"{m}/Library/Developer"],
        "photos": [f"{m}/Pictures"],
        "media": [f"{m}/Music", f"{m}/Movies"],
        "mail": [f"{m}/Library/Mail"],
        "messages": [f"{m}/Library/Messages"],
        "trash": [f"{m}/.Trashes"],
    }
    residuals = {
        "documents": {
            "base": m,
            "exclude": [
                f"{m}/Applications",
                f"{m}/Developer",
                f"{m}/Library",
                f"{m}/Pictures",
                f"{m}/Music",
                f"{m}/Movies",
                f"{m}/.Trashes",
                f"{m}/.Spotlight-V100",
                f"{m}/.fseventsd",
                f"{m}/.DocumentRevisions-V100",
                f"{m}/.TemporaryItems",
            ],
        },
    }
    return dirs, residuals


def _dir_state(path: str) -> str:
    """"ok" / "denied" / "missing" for one path; probes directory readability (TCC / chmod 000)."""
    try:
        st = os.lstat(path)
    except PermissionError:
        return "denied"
    except OSError:
        return "missing"
    if stat.S_ISDIR(st.st_mode):
        try:
            with os.scandir(path) as it:
                next(it, None)
        except PermissionError:
            return "denied"
        except OSError:
            return "missing"
    return "ok"


def _path_dev(path: str) -> int | None:
    try:
        return os.stat(path).st_dev
    except OSError:
        return None


def _df_row_dev(device: str, mount: str) -> int | None:
    """Device number of the filesystem a `df` row reported, tied to that row's device node."""
    if mount == "/":
        return _path_dev(mount)  # the sealed root mounts a snapshot whose node differs
    try:
        return os.stat(f"/dev/{device}").st_rdev
    except OSError:
        return None


def _default_list_dir(path: str) -> list[str]:
    with os.scandir(path) as it:
        return sorted(entry.path for entry in it)


def parse_du_output(text: str) -> dict[str, int]:
    """`du -sk` output ("KB<TAB>path" lines) into {path: kilobytes}."""
    sizes: dict[str, int] = {}
    for line in str(text or "").splitlines():
        kb, sep, path = line.partition("\t")
        if sep and path and kb.isdigit():
            sizes[path] = int(kb)
    return sizes


def _du_command(paths: list[str]) -> list[str]:
    """Build the `du -xsk` argv, pinned to Efficiency cores & throttled I/O on macOS."""
    base = ["du", "-xsk", "--", *paths]
    if sys.platform == "darwin" and os.path.exists(_TASKPOLICY_BIN):
        prefix = [_TASKPOLICY_BIN, "-b"]
        if os.path.exists(_NICE_BIN):
            prefix.extend([_NICE_BIN, "-n", "19"])
        return prefix + base
    return base


def _run_du(paths: list[str]) -> tuple[str, int]:
    """Run `du -xsk` with a longer bound than fast probes.

    Benign FileProvider/CloudStorage placeholder errors ("Resource deadlock
    avoided") are normalized to exit 0 so real permission denials stay distinct.
    """
    if not paths:
        return "", 0
    try:
        proc = subprocess.Popen(
            _du_command(paths),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            text=True,
            start_new_session=True,
        )
    except OSError:
        return "", 1
    try:
        stdout, stderr = proc.communicate(timeout=STORAGE_CATEGORY_DU_TIMEOUT_S)
    except (subprocess.TimeoutExpired, OSError, subprocess.SubprocessError):
        _kill_command(proc)
        _abandon(proc)
        return "", 1
    code = proc.returncode or 0
    if code != 0:
        err_lines = [line.strip() for line in (stderr or "").splitlines() if line.strip()]
        if err_lines and all(_BENIGN_DU_STDERR in line for line in err_lines):
            code = 0
    return stdout or "", code


def _scan_volume_categories(
    mount: str,
    *,
    config: dict[str, object] | None = None,
    dir_state=_dir_state,
    du_runner=_run_du,
    list_dir=None,
    path_dev=_path_dev,
    home: object = _UNSET,
) -> list[dict[str, object]]:
    """One volume's categories from du; restricted marks partially readable categories."""
    cfg = config or {}
    scan_home = _resolve_scan_home(cfg.get("home")) if home is _UNSET else home  # type: ignore[arg-type]
    if mount in (INTERNAL_VOLUME, "/") and not scan_home:
        return []

    mount_dev = path_dev(mount)

    def on_this_volume(path: str) -> bool:
        if mount_dev is None:
            return True
        p_dev = path_dev(path)
        return p_dev is None or p_dev == mount_dev

    registry, residuals = volume_category_spec(mount)
    merged_registry: dict[str, list[str]] = {cat: list(dirs) for cat, dirs in registry.items()}
    extra_paths = cfg.get("extra_paths") or {}
    if isinstance(extra_paths, dict):
        for cat, paths in extra_paths.items():
            if cat not in residuals:
                merged_registry.setdefault(cat, []).extend(paths)

    expanded: dict[str, list[str]] = {}
    all_direct_paths: set[str] = set()
    for category, dirs in merged_registry.items():
        seen: set[str] = set()
        resolved_dirs: list[str] = []
        for raw_path in dirs:
            exp = expand_category_path(raw_path, home=scan_home)
            if not exp:
                continue
            norm = os.path.normpath(exp)
            if norm in seen or not on_this_volume(norm):
                continue
            seen.add(norm)
            resolved_dirs.append(norm)
            all_direct_paths.add(norm)
        expanded[category] = resolved_dirs

    measured: dict[str, dict[str, object]] = {}
    measured_path_kb: dict[str, int] = {}

    for category, dirs in expanded.items():
        existing = [p for p in dirs if dir_state(p) != "missing"]
        if not existing:
            continue
        states = {p: dir_state(p) for p in existing}
        text, du_code = du_runner(existing)
        sizes = parse_du_output(text)
        for p in existing:
            if p in sizes:
                measured_path_kb[p] = sizes[p]
        kb = sum(sizes.get(p, 0) for p in existing)
        restricted = (
            any(states[p] == "denied" for p in existing)
            or du_code != 0
            or any(states[p] == "ok" and p not in sizes for p in existing)
        )
        entry: dict[str, object] = {"id": category, "megabytes": int(round(kb / 1024))}
        if restricted:
            entry["restricted"] = True
        measured[category] = entry

    for category, spec in residuals.items():
        base_exp = expand_category_path(str(spec["base"]), home=scan_home)
        if not base_exp:
            continue
        base = os.path.normpath(base_exp)
        base_state = dir_state(base)
        if base_state == "missing" or not on_this_volume(base):
            continue  # absent base or different volume -> nothing to attribute
        if base_state == "denied":
            if mount not in (INTERNAL_VOLUME, "/"):
                measured[category] = {"id": category, "megabytes": 0, "restricted": True}
            continue
        exclude_set: set[str] = set()
        for raw_ex in spec.get("exclude", []):  # type: ignore[union-attr]
            ex = expand_category_path(str(raw_ex), home=scan_home)
            if ex:
                exclude_set.add(os.path.normpath(ex))
        for direct_path in all_direct_paths:
            if os.path.dirname(direct_path) == base:
                exclude_set.add(direct_path)
        try:
            raw_entries = (list_dir or _default_list_dir)(base)
        except PermissionError:
            measured[category] = {"id": category, "megabytes": 0, "restricted": True}
            continue
        except OSError:
            continue
        entries = [
            norm
            for norm in (os.path.normpath(p) for p in raw_entries)
            if norm not in exclude_set and on_this_volume(norm)
        ]
        if not entries:
            continue
        child_states = {p: dir_state(p) for p in entries}
        denied_any = any(st == "denied" for st in child_states.values())
        ok_entries = [p for p, st in child_states.items() if st == "ok"]
        if not ok_entries and not denied_any:
            continue
        sizes = {}
        any_du_err = False
        for idx in range(0, len(ok_entries), STORAGE_CATEGORY_DU_BATCH):
            batch = ok_entries[idx:idx + STORAGE_CATEGORY_DU_BATCH]
            text, du_code = du_runner(batch)
            if du_code != 0:
                any_du_err = True
            sizes.update(parse_du_output(text))
        total_kb = sum(sizes.get(p, 0) for p in ok_entries)
        nested_kb = sum(
            kb
            for direct_path, kb in measured_path_kb.items()
            if any(direct_path.startswith(item.rstrip("/") + "/") for item in ok_entries)
        )
        docs_kb = max(0, total_kb - nested_kb)
        restricted = denied_any or any_du_err or any(p not in sizes for p in ok_entries)
        entry = {"id": category, "megabytes": int(round(docs_kb / 1024))}
        if restricted:
            entry["restricted"] = True
        measured[category] = entry

    ordered = [c for c in STORAGE_CATEGORY_ORDER if c in measured]
    ordered += [c for c in measured if c not in STORAGE_CATEGORY_ORDER]
    return [measured[c] for c in ordered]


def storage_category_scan(
    volumes: list[str] | None = None,
    *,
    config: dict[str, object] | None = None,
    dir_state=_dir_state,
    du_runner=_run_du,
    df_text: str | None = None,
    list_dir=None,
    path_dev=_path_dev,
) -> list[dict[str, object]]:
    """Per-volume category breakdowns, one entry per volume that measured anything."""
    cfg = config or {}
    if volumes is None:
        volumes = [primary_volume(df_text=df_text)]
        if cfg.get("external_volumes", True):
            exclude_vols = cfg.get("exclude_volumes")
            volumes.extend(external_volumes(df_text=df_text, exclude_volumes=exclude_vols))  # type: ignore[arg-type]
    result: list[dict[str, object]] = []
    for mount in volumes:
        # Tag the breakdown with the device it measured: read st_dev before and
        # after, and drop the result if the mount was absent or swapped meanwhile.
        dev_before = path_dev(mount)
        categories = _scan_volume_categories(
            mount,
            config=cfg,
            dir_state=dir_state,
            du_runner=du_runner,
            list_dir=list_dir,
            path_dev=path_dev,
        )
        if categories and dev_before is not None and path_dev(mount) == dev_before:
            result.append({"volume": mount, "dev": dev_before, "categories": categories})
    return result


def _volume_used_mb(mount: str) -> int | None:
    """Fast O(1) used-space snapshot in MiB via statvfs (no subprocess)."""
    try:
        st = os.statvfs(mount)
    except OSError:
        return None
    if st.f_blocks <= 0:
        return None
    used_bytes = max(0, (st.f_blocks - st.f_bfree) * st.f_frsize)
    return int(round(used_bytes / MB))


class StorageCategoryProbe:
    """Keeps a recent category scan in the background without wasting idle CPU/battery.

    Design for both freshness and power efficiency:
      * Periodic baseline is 4h on AC / 12h on battery instead of every 15m.
      * Idle-gated: if nobody has polled `/metrics` in `idle_pause_s` (5 min),
        periodic scans pause completely (0 wakeups, 0 `du` runs).
      * Delta-triggered: when `/metrics` is active and any volume's used space
        changes by >= `delta_mb` (default 128 MB) since its last scan (with a
        `min_rescan_s` debounce), ONLY the changed volume(s) are rescanned in
        the background so newly downloaded files show up promptly.
    """

    def __init__(
        self,
        interval: float = STORAGE_CATEGORY_SCAN_TTL_S,
        *,
        config: dict[str, object] | None = None,
        retry_interval: float = STORAGE_CATEGORY_RETRY_S,
        delta_mb: int = STORAGE_CATEGORY_DELTA_MB,
        min_rescan_s: float = STORAGE_CATEGORY_MIN_RESCAN_S,
        idle_pause_s: float = STORAGE_CATEGORY_IDLE_PAUSE_S,
        battery_check=is_on_battery,
    ):
        self._interval = max(1.0, interval)
        self._retry_interval = max(0.05, min(retry_interval, self._interval))
        self._delta_mb = max(1, int(delta_mb))
        self._min_rescan_s = max(0.0, float(min_rescan_s))
        self._idle_pause_s = max(0.0, float(idle_pause_s))
        self._battery_check = battery_check
        self._config = config
        self._lock = threading.Lock()
        self._sample: list[dict[str, object]] | None = None
        self._last_scan_at: float | None = None
        self._last_activity_at = 0.0
        self._volume_used_mb: dict[str, int] = {}
        self._volume_dev: dict[str, int | None] = {}
        self._pending_volumes: set[str] = set()
        # None = idle; empty set = full scan in progress; non-empty = targeted volumes in progress.
        self._scanning: set[str] | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._wake = threading.Event()

    def start(self) -> None:
        if self._thread is not None:
            return
        with self._lock:
            self._last_activity_at = time.monotonic()
        self._thread = threading.Thread(target=self._loop, name="storage-category-probe", daemon=True)
        self._thread.start()

    def _effective_interval(self) -> float:
        if self._interval == STORAGE_CATEGORY_SCAN_TTL_S:
            try:
                if self._battery_check():
                    return STORAGE_CATEGORY_BATTERY_TTL_S
            except Exception:
                pass
        return self._interval

    def _is_volume_eligible(self, mount: str, device: str | None = None) -> bool:
        """Fast pre-filter in `notify_activity`; `_refresh()` re-verifies against `df -kl`."""
        norm = os.path.normpath(mount)
        if norm in (INTERNAL_VOLUME, "/"):
            return True
        cfg = self._config or {}
        if not cfg.get("external_volumes", True):
            return False
        if not isinstance(device, str) or not re.fullmatch(r"disk\d+(?:s\d+)*", device):
            return False
        return _is_local_external_volume(
            f"/dev/{device}",
            norm,
            exclude_volumes=cfg.get("exclude_volumes"),  # type: ignore[arg-type]
        )

    def _eligible_scan_volumes(self) -> set[str]:
        """Authoritative local writable volumes from `df -kl` (matches full scan rules)."""
        cfg = self._config or {}
        df_text = run(["df", "-kl"], timeout=3.0)
        eligible = {primary_volume(df_text=df_text)}
        if cfg.get("external_volumes", True):
            eligible.update(external_volumes(
                df_text=df_text,
                exclude_volumes=cfg.get("exclude_volumes"),  # type: ignore[arg-type]
            ))
        return eligible

    def touch_activity(self) -> None:
        """Record an active `/metrics` cache hit without doing any filesystem I/O."""
        now = time.monotonic()
        should_wake = False
        with self._lock:
            self._last_activity_at = now
            if (
                self._sample is not None
                and self._last_scan_at is not None
                and self._scanning is None
                and (now - self._last_scan_at) >= self._effective_interval()
            ):
                should_wake = True
        if should_wake:
            self._wake.set()

    def notify_activity(self, disks: list[dict[str, object]] | None = None) -> bool:
        """Record an active `/metrics` poll and wake a targeted rescan if disk usage or device shifted."""
        now = time.monotonic()
        should_wake = False
        # Pre-filter ineligible mounts before touching statvfs/dev, and run probes outside the lock.
        observations: list[tuple[str, int | None, int | None]] = []
        if disks:
            for disk in disks:
                label = disk.get("label")
                if not isinstance(label, str) or not label:
                    continue
                device = disk.get("device") if isinstance(disk.get("device"), str) else None
                if not self._is_volume_eligible(label, device):
                    continue
                cur_used = _volume_used_mb(label)
                cur_dev = _df_row_dev(device, label) if device else _path_dev(label)
                observations.append((label, cur_used, cur_dev))

        with self._lock:
            self._last_activity_at = now
            if self._sample is not None and self._last_scan_at is not None:
                scanning = self._scanning
                full_scan_running = scanning is not None and len(scanning) == 0
                if not full_scan_running:
                    for label, cur_used, cur_dev in observations:
                        if scanning is not None and label in scanning:
                            continue  # already being scanned right now
                        prev_used = self._volume_used_mb.get(label)
                        prev_dev = self._volume_dev.get(label)
                        # Same-path replacement (different st_dev) must rescan even with similar usage.
                        if prev_dev is not None and cur_dev is not None and cur_dev != prev_dev:
                            self._pending_volumes.add(label)
                        elif prev_used is None:
                            if any(v.get("volume") == label for v in self._sample):
                                if cur_used is not None:
                                    self._volume_used_mb[label] = cur_used
                                if cur_dev is not None:
                                    self._volume_dev[label] = cur_dev
                            else:
                                self._pending_volumes.add(label)
                        elif cur_used is not None and abs(cur_used - prev_used) >= self._delta_mb:
                            self._pending_volumes.add(label)
                if not full_scan_running:
                    if self._pending_volumes and (now - self._last_scan_at) >= self._min_rescan_s:
                        should_wake = True
                    elif self._scanning is None and (now - self._last_scan_at) >= self._effective_interval():
                        should_wake = True
        if should_wake:
            self._wake.set()
        return should_wake

    def _loop(self) -> None:
        while not self._stop.is_set():
            with self._lock:
                pending = list(self._pending_volumes)
                self._pending_volumes.clear()
                self._scanning = set(pending)
                self._wake.clear()
            try:
                ok = self._refresh(volumes=pending if pending else None)
            finally:
                with self._lock:
                    self._scanning = None
            if self._stop.is_set():
                break
            with self._lock:
                has_pending = bool(self._pending_volumes)
                since_scan = (time.monotonic() - self._last_scan_at) if self._last_scan_at is not None else self._min_rescan_s
            if has_pending:
                wait_s = max(0.0, self._min_rescan_s - since_scan)
                if wait_s <= 0 or not self._stop.wait(wait_s):
                    continue
                break
            delay = self._effective_interval() if ok else self._retry_interval
            woken = self._wake.wait(delay)
            if self._stop.is_set():
                break
            if not woken and ok and self._idle_pause_s > 0:
                # Sleep indefinitely while no /metrics client is polling.
                while not self._stop.is_set():
                    with self._lock:
                        idle_for = time.monotonic() - self._last_activity_at
                        has_pending = bool(self._pending_volumes)
                        if not has_pending and idle_for >= self._idle_pause_s:
                            self._wake.clear()
                    if has_pending or idle_for < self._idle_pause_s:
                        break
                    self._wake.wait()

    def _refresh(self, volumes: list[str] | None = None) -> bool:
        started = time.monotonic()
        dev_before: dict[str, int | None] = {}
        if volumes:
            eligible = self._eligible_scan_volumes()
            volumes = [v for v in volumes if os.path.normpath(v) in eligible]
            if not volumes:
                with self._lock:
                    self._scanning = None
                return True
            dev_before = {v: _path_dev(v) for v in volumes}
        try:
            scanned = storage_category_scan(volumes=volumes, config=self._config) if volumes else storage_category_scan(config=self._config)
        except Exception:
            traceback.print_exc()
            print("sparkdash-mac-agent: storage-category scan failed", file=sys.stderr, flush=True)
            return False
        now = time.monotonic()
        # Probe post-scan statvfs/dev OUTSIDE self._lock so stalled filesystem
        # I/O can never block touch_activity() or sample() on /metrics cache hits.
        updated_by_vol = {v["volume"]: v for v in scanned if isinstance(v, dict) and v.get("volume")}
        post_used: dict[str, int | None] = {}
        post_dev: dict[str, int | None] = {}
        probe_vols = set(volumes) if volumes else set(updated_by_vol)
        for vol in probe_vols:
            if volumes and vol not in updated_by_vol:
                cur_dev = _path_dev(vol)
                post_dev[vol] = cur_dev
                # Skip statvfs when a mount disappeared or swapped mid-scan.
                if dev_before.get(vol) is not None and cur_dev == dev_before.get(vol):
                    post_used[vol] = _volume_used_mb(vol)
            else:
                post_used[vol] = _volume_used_mb(vol)

        with self._lock:
            if volumes and self._sample is not None:
                requested = set(volumes)
                merged = [v for v in self._sample if v.get("volume") not in requested]
                merged.extend(updated_by_vol.values())
                self._sample = merged
                for vol in requested:
                    row = updated_by_vol.get(vol)
                    if row is None:
                        cur_dev = post_dev.get(vol)
                        before = dev_before.get(vol)
                        if before is not None and cur_dev == before:
                            # Stable empty volume (0 categories, unchanged device): keep baseline
                            # so polling does not rescan it every debounce interval.
                            used = post_used.get(vol)
                            if used is not None:
                                self._volume_used_mb[vol] = used
                            self._volume_dev[vol] = cur_dev
                        else:
                            # Volume was unmounted or swapped mid-scan; drop baseline so
                            # the next poll re-queues it if still mounted.
                            self._volume_used_mb.pop(vol, None)
                            self._volume_dev.pop(vol, None)
                        continue
                    used = post_used.get(vol)
                    if used is not None:
                        self._volume_used_mb[vol] = used
                    else:
                        self._volume_used_mb.pop(vol, None)
                    if row.get("dev") is not None:
                        self._volume_dev[vol] = row.get("dev")  # type: ignore[assignment]
                    else:
                        self._volume_dev.pop(vol, None)
            else:
                self._sample = scanned
                new_used: dict[str, int] = {}
                new_dev: dict[str, int | None] = {}
                for row in scanned:
                    vol = row.get("volume")
                    if isinstance(vol, str):
                        used = post_used.get(vol)
                        if used is not None:
                            new_used[vol] = used
                        new_dev[vol] = row.get("dev")  # type: ignore[assignment]
                self._volume_used_mb = new_used
                self._volume_dev = new_dev
            self._last_scan_at = now
            self._scanning = None
        scope = f"delta {len(volumes)} vol" if volumes else f"{len(scanned)} volumes"
        print(
            f"sparkdash-mac-agent: storage categories refreshed in {now - started:.1f}s "
            f"({sum(len(v.get('categories') or []) for v in scanned)} categories on {scope})",
            file=sys.stderr,
            flush=True,
        )
        return True

    def sample(self) -> list[dict[str, object]] | None:
        with self._lock:
            if self._sample is not None:
                return self._sample
            background = self._thread is not None
        if background:
            return None
        try:
            sample = storage_category_scan(config=self._config)
        except Exception:
            return None
        with self._lock:
            self._sample = sample
        return sample

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()


_FDA_CHECK_PATHS = (
    "~/Documents",
    "~/Desktop",
    "~/Downloads",
    "~/Pictures",
    "~/Pictures/Photos Library.photoslibrary",
    "~/.Trash",
    "~/Library/Mail",
    "~/Library/Messages",
)


BRANDED_APP_BUNDLE_NAME = "SparkDash Mac Agent.app"


INSTALLED_APP_BUNDLE = Path("/Library/Application Support/ai.onyx.sparkdash-mac-agent") / BRANDED_APP_BUNDLE_NAME


def resolve_fda_target(installed_app: str | Path | None = None) -> str | None:
    """The installed `SparkDash Mac Agent.app`, the only item that should get Full Disk Access.

    There is deliberately no interpreter fallback: granting Full Disk Access to
    python3 or Python.app would extend it to every Python program on the Mac.
    """
    app = Path(installed_app) if installed_app is not None else INSTALLED_APP_BUNDLE
    # A launcher left over from an older install (no Hardened Runtime) must never be granted.
    return str(app) if app.is_dir() and _signed_with_hardened_runtime(app) else None


def _signed_with_hardened_runtime(app: Path) -> bool:
    try:
        info = subprocess.run(["/usr/bin/codesign", "-dv", str(app)], capture_output=True, text=True,
                              timeout=5.0, check=False)
    except (OSError, subprocess.SubprocessError):
        return False
    match = re.search(r"^CodeDirectory .*flags=0x[0-9a-f]+\(([^)]*)\)", info.stderr, re.M)
    return bool(match) and "runtime" in match.group(1).split(",")


def setup_fda(
    *,
    home: str | None = None,
    open_ui: bool | None = None,
    opener=subprocess.run,
    dir_state=_dir_state,
) -> int:
    """Print the single Full Disk Access target and optionally open Finder + Settings."""
    target = resolve_fda_target()
    scan_home = home or _resolve_scan_home()
    checks: list[tuple[str, str]] = []
    for raw in _FDA_CHECK_PATHS:
        expanded = expand_category_path(raw, home=scan_home)
        if expanded:
            checks.append((expanded, dir_state(expanded)))
    for path, state in checks:
        print(f"  {state:7s}  {path}")
    if target is None:
        print(
            f"No hardened {BRANDED_APP_BUNDLE_NAME} is installed. Reinstall with "
            "`install-privileged-collector.sh --storage-categories` (needs the Xcode Command Line Tools). "
            "Do not grant Full Disk Access to python3 or Python.app: every Python program would inherit it."
        )
        return 1
    print(f"Full Disk Access target: {target}")
    any_denied = any(state == "denied" for _, state in checks)
    should_open = (
        (sys.platform == "darwin" and not os.environ.get("SSH_CONNECTION"))
        if open_ui is None
        else open_ui
    )
    if should_open:
        opener(["open", "-R", target], check=False)
        opener(
            ["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"],
            check=False,
        )
        print("Opened Finder and Privacy & Security -> Full Disk Access.")
        print("Drag the highlighted item into Full Disk Access, turn it on, then restart the agent/daemon.")
    elif any_denied:
        print(f"Add {target} under System Settings -> Privacy & Security -> Full Disk Access, then restart the agent/daemon.")
    if not any_denied:
        print(
            "All checked folders are readable in this session (if running from Terminal/SSH, "
            "access may be inherited from your terminal app). Ensure the background daemon "
            f"also has {target} enabled in Full Disk Access."
        )
    return 0


def default_interface() -> str | None:
    text = run(["route", "-n", "get", "default"], timeout=3.0)
    match = re.search(r"interface:\s*(\S+)", text)
    return match.group(1) if match else None


def parse_netstat_bytes(text: str) -> dict[str, object] | None:
    """Byte counters for the link-level row of `netstat -ib -I <iface>`."""
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 11 and re.fullmatch(r"<Link#\d+>", parts[2]):
            try:
                return {
                    "name": parts[0],
                    "rxBytes": int(parts[6]),
                    "txBytes": int(parts[9]),
                }
            except ValueError:
                return None
    return None


def network_stats(
    probe: "NetworkProbe | None" = None,
    *,
    iface_override: str | None = None,
) -> tuple[dict[str, object] | None, list[str]]:
    """Primary interface counters + address, or None when the Mac has no route.

    With a probe, counters come from its native/background read so a slow build
    never serves the same bytes twice; without one (`--once`), they are read
    via native sysctl(NET_RT_IFLIST2) or inline `netstat -ib`.
    """
    notes: list[str] = []
    iface = iface_override or default_interface()
    if not iface:
        notes.append("no default route")
        return None, notes
    counters = probe.counters_for(iface) if probe else None
    if counters is None and _can_use_native():
        native = _get_native()
        table = native.if_counters() if native is not None else None
        if table is not None:
            counters = table.get(iface)
            if counters is None and iface_override is not None:
                # Cached default interface disappeared; re-check route once.
                iface = default_interface()
                if not iface:
                    notes.append("no default route")
                    return None, notes
                counters = table.get(iface)
    if counters is None:
        text = run(["netstat", "-ib", "-I", iface], timeout=3.0)
        counters = parse_netstat_bytes(text)
    if counters is None:
        notes.append(f"no link counters for {iface}")
        return None, notes
    ip = None
    if _can_use_native():
        native = _get_native()
        if native is not None:
            ip = native.if_ipv4(iface)
    if ip is None and not _can_use_native():
        ip = run(["ipconfig", "getifaddr", iface], timeout=2.0).strip() or None
    interfaces = [{
        "name": iface,
        "rxBytes": counters["rxBytes"],
        "txBytes": counters["txBytes"],
        "ip": ip,
        "operstate": "up",
    }]
    if not ip:
        notes.append(f"no IPv4 address on {iface}")
    return {"primaryInterface": iface, "interfaces": interfaces}, notes


def probe_reachability(probes=REACHABILITY_PROBES) -> list[dict[str, object]]:
    """TCP connect probes (no DNS) so 'network up' means 'can leave the link'."""
    results: list[dict[str, object]] = []
    for host, port in probes:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(0.4)
        started = time.monotonic()
        ok = False
        try:
            sock.connect((host, port))
            ok = True
        except OSError:
            ok = False
        finally:
            sock.close()
        results.append({
            "target": f"{host}:{port}",
            "ok": ok,
            "rttMs": int(round((time.monotonic() - started) * 1000)),
        })
    return results


def parse_powermetrics(text: str) -> dict[str, object]:
    src = text or ""

    def num(pattern: str) -> float | None:
        match = re.search(pattern, src)
        return float(match.group(1)) if match else None

    def watts(pattern: str) -> float | None:
        value = num(pattern)
        return None if value is None else round(value / 1000, 1)

    pressure = re.search(r"Current pressure level:\s*(\w+)", src)
    return {
        "gpuActivePct": num(r"GPU HW active residency:\s*([\d.]+)%"),
        "gpuFreqMHz": num(r"GPU HW active frequency:\s*([\d.]+)\s*MHz"),
        "gpuW": watts(r"GPU Power:\s*([\d.]+)\s*mW"),
        "cpuW": watts(r"CPU Power:\s*([\d.]+)\s*mW"),
        "aneW": watts(r"ANE Power:\s*([\d.]+)\s*mW"),
        "combinedW": watts(r"Combined Power \(CPU \+ GPU \+ ANE\):\s*([\d.]+)\s*mW"),
        "thermalPressure": pressure.group(1) if pressure else None,
    }


# powermetrics text format, from the tool itself: `CPU die temperature: %.2f C%s`.
_DIE_TEMPERATURE_RE = re.compile(
    r"^(CPU|GPU) die temperature:\s*([\d.]+)\s*°?\s*C\b",
    re.IGNORECASE | re.MULTILINE,
)
_SMC_CPU_PREFIXES = ("Tp", "Te", "Ts")
_SMC_GPU_PREFIX = "Tg"
_SMC_KEYS: tuple[list[str], list[str]] | None = None
_SMC_SESSION = None
_SMC_READ_LOCK = threading.Lock()
_SMC_READ = None


def parse_powermetrics_temperatures(text: str) -> dict[str, object]:
    """Parse CPU and GPU die temperatures from powermetrics text.

    This is the only interpreter of that text. Missing lines stay None; nothing
    is invented. Units are celsius when a line is present. The optional suffix
    after `C` (the tool's `%s`) is ignored.
    """
    cpu = gpu = None
    unit = None
    for match in _DIE_TEMPERATURE_RE.finditer(text or ""):
        try:
            value = round(float(match.group(2)), 2)
        except ValueError:
            continue
        if not 0 < value <= 150:
            continue
        unit = "celsius"
        if match.group(1).lower() == "cpu":
            cpu = value
        else:
            gpu = value
    return {"cpuCelsius": cpu, "gpuCelsius": gpu, "unit": unit}


class _SmcSession:
    """Persistent AppleSMC IOKit connection with cached key metadata.

    Reuses the IOServiceOpen handle and per-key KeyInfo structs across polls so
    temperature reads skip library lookup, open/close, and metadata IPCs.
    """

    def __init__(self) -> None:
        import ctypes
        import ctypes.util
        import struct

        self._ctypes = ctypes
        self._struct = struct
        iokit_path = ctypes.util.find_library("IOKit")
        if not iokit_path:
            raise OSError("IOKit library not found")
        iokit = ctypes.cdll.LoadLibrary(iokit_path)

        class KeyDataVer(ctypes.Structure):
            _fields_ = [
                ("major", ctypes.c_uint8), ("minor", ctypes.c_uint8),
                ("build", ctypes.c_uint8), ("reserved", ctypes.c_uint8),
                ("release", ctypes.c_uint16),
            ]

        class PLimitData(ctypes.Structure):
            _fields_ = [
                ("version", ctypes.c_uint16), ("length", ctypes.c_uint16),
                ("cpu_p_limit", ctypes.c_uint32), ("gpu_p_limit", ctypes.c_uint32),
                ("mem_p_limit", ctypes.c_uint32),
            ]

        class KeyInfo(ctypes.Structure):
            _fields_ = [
                ("data_size", ctypes.c_uint32), ("data_type", ctypes.c_uint32),
                ("data_attributes", ctypes.c_uint8),
            ]

        class KeyData(ctypes.Structure):
            _fields_ = [
                ("key", ctypes.c_uint32), ("vers", KeyDataVer), ("p_limit_data", PLimitData),
                ("key_info", KeyInfo), ("result", ctypes.c_uint8), ("status", ctypes.c_uint8),
                ("data8", ctypes.c_uint8), ("data32", ctypes.c_uint32),
                ("bytes", ctypes.c_uint8 * 32),
            ]

        iokit.IOServiceMatching.argtypes = [ctypes.c_char_p]
        iokit.IOServiceMatching.restype = ctypes.c_void_p
        iokit.IOServiceGetMatchingService.argtypes = [ctypes.c_uint, ctypes.c_void_p]
        iokit.IOServiceGetMatchingService.restype = ctypes.c_uint
        iokit.IOServiceOpen.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint)]
        iokit.IOServiceOpen.restype = ctypes.c_int
        iokit.IOServiceClose.argtypes = [ctypes.c_uint]
        iokit.IOServiceClose.restype = ctypes.c_int
        iokit.IOObjectRelease.argtypes = [ctypes.c_uint]
        iokit.IOConnectCallStructMethod.argtypes = [
            ctypes.c_uint, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t,
            ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
        ]
        iokit.IOConnectCallStructMethod.restype = ctypes.c_int

        task_port = ctypes.c_uint.in_dll(iokit, "mach_task_self_").value
        service = iokit.IOServiceGetMatchingService(0, iokit.IOServiceMatching(b"AppleSMC"))
        if not service:
            raise OSError("AppleSMC service unavailable")
        conn = ctypes.c_uint(0)
        if iokit.IOServiceOpen(service, task_port, 0, ctypes.byref(conn)) != 0:
            iokit.IOObjectRelease(service)
            raise OSError("IOServiceOpen(AppleSMC) failed")

        self._iokit = iokit
        self._KeyData = KeyData
        self._KeyInfo = KeyInfo
        self._service = service
        self._conn = conn.value
        self._key_info: dict[str, object] = {}

    def close(self) -> None:
        try:
            if self._conn:
                self._iokit.IOServiceClose(self._conn)
                self._conn = 0
            if self._service:
                self._iokit.IOObjectRelease(self._service)
                self._service = 0
        except OSError:
            pass

    def _call(self, data):
        ctypes = self._ctypes
        out = self._KeyData()
        olen = ctypes.c_size_t(ctypes.sizeof(self._KeyData))
        err = self._iokit.IOConnectCallStructMethod(
            self._conn, 2, ctypes.byref(data), ctypes.sizeof(data),
            ctypes.byref(out), ctypes.byref(olen),
        )
        if err or out.result:
            return None
        return out

    @staticmethod
    def _key_id(name: str) -> int:
        return int.from_bytes(name.encode("ascii"), "big")

    def read_info(self, name: str):
        cached = self._key_info.get(name)
        if cached is not None:
            return cached
        out = self._call(self._KeyData(data8=9, key=self._key_id(name)))
        if out is None:
            return None
        info = self._KeyInfo(
            data_size=out.key_info.data_size,
            data_type=out.key_info.data_type,
            data_attributes=out.key_info.data_attributes,
        )
        self._key_info[name] = info
        return info

    def read_bytes(self, name: str, info) -> bytes | None:
        out = self._call(self._KeyData(data8=5, key=self._key_id(name), key_info=info))
        if out is None:
            return None
        return bytes(out.bytes[: info.data_size])

    def discover_keys(self) -> tuple[list[str], list[str]]:
        count_info = self.read_info("#KEY")
        raw_count = self.read_bytes("#KEY", count_info) if count_info else None
        count = int.from_bytes(raw_count, "big") if raw_count else 0
        found_cpu: list[str] = []
        found_gpu: list[str] = []
        for index in range(count):
            named = self._call(self._KeyData(data8=8, data32=index))
            if named is None:
                continue
            name = named.key.to_bytes(4, "big").decode("latin1")
            if len(name) != 4:
                continue
            info = self.read_info(name)
            if info is None or info.data_size != 4 or info.data_type.to_bytes(4, "big") != b"flt ":
                continue
            if name.startswith(_SMC_CPU_PREFIXES):
                found_cpu.append(name)
            elif name.startswith(_SMC_GPU_PREFIX):
                found_gpu.append(name)
        return found_cpu, found_gpu

    def average_floats(self, keys: list[str]) -> float | None:
        values: list[float] = []
        for name in keys:
            info = self.read_info(name)
            raw = self.read_bytes(name, info) if info is not None else None
            if raw is None or len(raw) < 4:
                continue
            value = self._struct.unpack("<f", raw[:4])[0]
            if 0 < value <= 150:
                values.append(value)
        if not values:
            return None
        return round(sum(values) / len(values), 2)


def _smc_temperature_text_from_reader() -> str:
    """Read AppleSMC float keys and render them as powermetrics die lines.

    Apple Silicon powermetrics has no die-temperature format strings. The same
    OS power controller still exposes Tp/Te/Ts (CPU) and Tg (GPU) floats. Those
    averages are printed in the powermetrics text shape so
    `parse_powermetrics_temperatures` remains the only parser. Failures return
    "" — never a guessed number.
    """
    global _SMC_KEYS, _SMC_SESSION
    try:
        if _SMC_SESSION is None:
            _SMC_SESSION = _SmcSession()
        session = _SMC_SESSION
        cpu_keys, gpu_keys = _SMC_KEYS or ([], [])
        if not cpu_keys and not gpu_keys:
            cpu_keys, gpu_keys = session.discover_keys()
            if cpu_keys or gpu_keys:
                _SMC_KEYS = (cpu_keys, gpu_keys)
        cpu = session.average_floats(cpu_keys)
        gpu = session.average_floats(gpu_keys)
        if cpu is None and gpu is None and (cpu_keys or gpu_keys):
            # Connection may have gone stale across sleep/wake; reset for next poll.
            session.close()
            _SMC_SESSION = None
    except Exception:
        if _SMC_SESSION is not None:
            _SMC_SESSION.close()
            _SMC_SESSION = None
        cpu = gpu = None

    lines = []
    if cpu is not None:
        lines.append(f"CPU die temperature: {cpu:.2f} C")
    if gpu is not None:
        lines.append(f"GPU die temperature: {gpu:.2f} C")
    return "\n".join(lines)


def read_smc_temperature_text(timeout: float = 4.0) -> str:
    """Bound the SMC read so a stuck controller cannot wedge collection.

    The first sample enumerates keys and can take a couple of seconds. Later
    samples reuse the key list and stay inside the same collection cadence.
    """
    global _SMC_READ
    with _SMC_READ_LOCK:
        if _SMC_READ is None:
            box: dict[str, str] = {}

            def work() -> None:
                try:
                    box["text"] = _smc_temperature_text_from_reader()
                except Exception:
                    box["text"] = ""

            thread = threading.Thread(target=work, name="smc-temp", daemon=True)
            _SMC_READ = (thread, box)
            thread.start()
        else:
            thread, box = _SMC_READ
    thread.join(_bounded_timeout(timeout))
    with _SMC_READ_LOCK:
        if thread.is_alive():
            return ""
        if _SMC_READ is not None and _SMC_READ[0] is thread:
            _SMC_READ = None
        return box.get("text", "")


def resolve_die_temperatures(powermetrics_text: str, *, elevated: bool,
                             smc_text: str | None = None) -> dict[str, object]:
    """Publish die temperatures only for an elevated collector.

    An ordinary user keeps nulls. Root uses powermetrics text first, then SMC
    text rendered in that same shape. Both paths go through
    `parse_powermetrics_temperatures`.
    """
    empty = {
        "cpuCelsius": None, "gpuCelsius": None, "unit": None,
        "cpuSource": None, "gpuSource": None,
    }
    if not elevated:
        return empty
    parsed = parse_powermetrics_temperatures(powermetrics_text)
    cpu_source = "powermetrics" if parsed["cpuCelsius"] is not None else None
    gpu_source = "powermetrics" if parsed["gpuCelsius"] is not None else None
    if parsed["cpuCelsius"] is None or parsed["gpuCelsius"] is None:
        fallback_text = smc_text if smc_text is not None else read_smc_temperature_text()
        fallback = parse_powermetrics_temperatures(fallback_text)
        if parsed["cpuCelsius"] is None and fallback["cpuCelsius"] is not None:
            parsed["cpuCelsius"] = fallback["cpuCelsius"]
            cpu_source = "smc"
        if parsed["gpuCelsius"] is None and fallback["gpuCelsius"] is not None:
            parsed["gpuCelsius"] = fallback["gpuCelsius"]
            gpu_source = "smc"
        if parsed["unit"] is None:
            parsed["unit"] = fallback["unit"]
    parsed["cpuSource"] = cpu_source
    parsed["gpuSource"] = gpu_source
    return parsed


def gpu_stats(allow_powermetrics: bool) -> tuple[dict[str, object], list[dict[str, str]]]:
    """GPU/ANE/power block plus explicit `unavailable` entries for what we can't read.

    powermetrics is the only source for GPU residency, GPU/CPU/ANE power and
    thermal pressure, and it needs root. Without it these fields stay null and
    are listed as unavailable — the dashboard renders "n/a", not 0.
    """
    unavailable: list[dict[str, str]] = []
    block: dict[str, object] = {
        "powermetrics": "not-attempted",
        "activePercent": None,
        "freqMHz": None,
        "powerW": None,
        "cpuW": None,
        "anePowerW": None,
        "combinedPowerW": None,
        "thermalPressure": None,
    }
    if not allow_powermetrics:
        reason = "powermetrics requires root (run as a LaunchDaemon, or grant sudo -n)"
        unavailable.append({"metric": "gpu.utilization", "reason": reason})
        unavailable.append({"metric": "gpu.power", "reason": reason})
        unavailable.append({"metric": "ane.power", "reason": reason})
        unavailable.append({"metric": "cpu.power", "reason": reason})
        block["powermetrics"] = "requires-root"
        return block, unavailable

    command = POWERMETRICS_CMD if os.geteuid() == 0 else ["sudo", "-n"] + POWERMETRICS_CMD
    text = run(command, timeout=8.0)
    # Kept off the published snapshot. collect_snapshot parses temperatures from
    # this same call so a root sample does not shell out a second time.
    block["_powermetricsText"] = text
    parsed = parse_powermetrics(text)
    if parsed["gpuActivePct"] is None and parsed["combinedW"] is None:
        reason = "powermetrics returned no samples (not permitted, or unsupported on this Mac)"
        unavailable.append({"metric": "gpu.utilization", "reason": reason})
        unavailable.append({"metric": "gpu.power", "reason": reason})
        unavailable.append({"metric": "ane.power", "reason": reason})
        unavailable.append({"metric": "cpu.power", "reason": reason})
        block["powermetrics"] = "failed"
        return block, unavailable

    block.update({
        "powermetrics": "ok",
        "activePercent": parsed["gpuActivePct"],
        "freqMHz": parsed["gpuFreqMHz"],
        "powerW": parsed["gpuW"],
        "cpuW": parsed["cpuW"],
        "anePowerW": parsed["aneW"],
        "combinedPowerW": parsed["combinedW"],
        "thermalPressure": parsed["thermalPressure"],
    })
    if parsed["cpuW"] is None:
        unavailable.append({"metric": "cpu.power", "reason": "CPU power was not reported by powermetrics"})
    return block, unavailable


# ─── runtime detection (data-driven) ─────────────────────────────────────────

def load_inventory(path: Path) -> dict[str, object]:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as err:
        raise SystemExit(f"sparkdash-mac-agent: cannot read runtime inventory {path}: {err}")
    if not isinstance(data, dict) or not isinstance(data.get("runtimes"), list):
        raise SystemExit(f"sparkdash-mac-agent: {path} has no 'runtimes' array")
    return data


def list_processes() -> dict[int, dict[str, object]]:
    """pid -> process identity, from `ps` (argv survives, unlike lsof's 16-char command)."""
    text = run(["ps", "-Ao", "pid=,ppid=,uid=,args="], timeout=3.0, strict=True)
    if not text.strip():
        raise RuntimeError("process inventory is unavailable")
    procs: dict[int, dict[str, object]] = {}
    for line in text.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 4:
            continue
        try:
            pid, ppid, uid = int(parts[0]), int(parts[1]), int(parts[2])
        except ValueError:
            continue
        argv_text = parts[3]
        argv = argv_text.split()
        procs[pid] = {
            "pid": pid,
            "ppid": ppid,
            "uid": uid,
            "argv": argv,
            "argvText": argv_text,
            "comm": _basename(argv[0]) if argv else "",
            "script": _script_identity(argv),
        }
    if not procs:
        raise RuntimeError("process inventory could not be parsed")
    return procs


def _basename(token: str) -> str:
    return os.path.basename(token.split(" ")[0]) if token else ""


def _script_identity(argv: list[str]) -> str:
    """For an interpreter, the script it is running ("python3 server.py" -> "server.py")."""
    for token in argv[1:]:
        if token.startswith("-"):
            continue
        name = os.path.basename(token)
        if name.endswith((".py", ".sh", ".js")):
            return name
        return name or ""
    return ""


def listening_sockets() -> dict[int, list[dict[str, object]]]:
    """pid -> [{port, address}] for TCP listeners, via lsof (same user, no root)."""
    text = run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], timeout=4.0, strict=True, allowed_codes=(0, 1))
    out: dict[int, list[dict[str, object]]] = {}
    pid: int | None = None
    for line in text.splitlines():
        if line.startswith("p"):
            try:
                pid = int(line[1:])
            except ValueError:
                pid = None
        elif line.startswith("n") and pid is not None:
            name = line[1:]
            port = _name_to_port(name)
            if port:
                out.setdefault(pid, []).append({"port": port, "address": name})
    return out


def _name_to_port(name: str) -> int | None:
    """lsof address ("127.0.0.1:8300", "*.8100", "[::1]:8201") -> port."""
    tail = name.rsplit(")", 1)[-1]
    match = re.search(r":(\d+)$", tail)
    return int(match.group(1)) if match else None


def extract_model(argv: list[str], spec: dict[str, object]) -> str | None:
    """Served model, read out of argv: a configured flag first, then a positional
    OWNER/REPO-ish token."""
    for flag in spec.get("flags") or []:
        for index, token in enumerate(argv):
            if token == flag and index + 1 < len(argv):
                return _display_model(argv[index + 1])
            if token.startswith(flag + "="):
                return _display_model(token.split("=", 1)[1])
    if spec.get("positional"):
        for token in argv[1:]:
            if token.startswith("-"):
                continue
            if re.fullmatch(r"[\w.\-]+/[\w.\-]+", token):
                return token
    return None


def _display_model(value: str) -> str:
    """Show an id as-is; collapse an absolute model directory path to its last two parts."""
    value = value.strip().strip("'\"")
    if not value.startswith(("/", "./", "~/")):
        return value
    parts = [part for part in value.rstrip("/").split(os.sep) if part]
    return os.path.join(*parts[-2:]) if len(parts) >= 2 else value


def _entry_matches(entry: dict[str, object], proc: dict[str, object]) -> bool:
    exe = entry.get("exe")
    if exe:
        identity = f"{proc['comm']} {proc['script']}"
        if not (re.search(str(exe), str(proc["comm"])) or re.search(str(exe), str(proc["script"]))
                or re.search(str(exe), identity)):
            return False
    for pattern in entry.get("argvAll") or []:
        if not re.search(str(pattern), str(proc["argvText"])):
            return False
    return bool(entry.get("argvAll") or exe)


def health_check(port: int, path: str, timeout_ms: int, api_key_file=None) -> dict[str, object]:
    """GET the entry's health path on loopback: proves 'serving', and often names the model."""
    url = f"http://127.0.0.1:{port}{path}"
    try:
        if api_key_file:
            # Share the control runner's private-file and loopback-only HTTP
            # boundary. No proxy, redirect, argv, or public payload sees the key.
            from profile_runner import load_api_key, request_json
            data = request_json(port, path, timeout=timeout_ms / 1000,
                                api_key=load_api_key(Path(api_key_file).expanduser()))
            status = 200
        else:
            with urllib.request.urlopen(url, timeout=timeout_ms / 1000) as response:
                body = response.read(65536).decode("utf-8", "replace")
                status = int(getattr(response, "status", 200))
            try:
                data = json.loads(body)
            except ValueError:
                data = None
    except Exception:
        return {"ok": False, "url": url}
    model = None
    if isinstance(data, dict):
        for key in ("data", "models"):
            rows = data.get(key)
            if isinstance(rows, list) and rows and isinstance(rows[0], dict):
                model = rows[0].get("id") or rows[0].get("model") or None
                break
        model = model or data.get("model")
    return {"ok": 200 <= status < 400, "url": url, "model": model}


def detect_runtimes(inventory: dict[str, object], procs: dict[int, dict[str, object]],
                    listeners: dict[int, list[dict[str, object]]]) -> list[dict[str, object]]:
    if os.geteuid() == 0:
        try:
            console_uid = os.stat("/dev/console").st_uid
        except OSError:
            return []
        if console_uid == 0:
            return []
        procs = {pid: proc for pid, proc in procs.items() if proc.get("uid") == console_uid}
    procs = {
        pid: proc for pid, proc in procs.items()
        if pid != os.getpid() and not any(
            os.path.basename(token) == "sparkdash_mac_agent.py" for token in proc["argv"]
        )
    }
    defaults = inventory.get("defaults") or {}
    default_health = defaults.get("health") or {"path": "/v1/models", "timeoutMs": 750}
    default_model = defaults.get("model") or {"flags": ["--model"], "positional": False}
    entries = [e for e in inventory.get("runtimes") or [] if isinstance(e, dict)]

    found: list[dict[str, object]] = []
    claimed: set[int] = set()

    for entry in entries:
        role = str(entry.get("role") or "server")
        wanted_ports = [int(p) for p in entry.get("ports") or []]
        for pid, proc in procs.items():
            if pid in claimed or not _entry_matches(entry, proc):
                continue
            owned = listeners.get(pid) or []
            port = None
            if role != "watchdog":
                if wanted_ports:
                    port = next((row["port"] for row in owned if row["port"] in wanted_ports), None)
                    if port is None:
                        continue
                elif owned:
                    port = owned[0]["port"]
            record: dict[str, object] = {
                "name": entry.get("name"),
                "label": entry.get("label") or entry.get("name"),
                "role": role,
                "pid": pid,
                "command": proc["comm"],
                "script": proc["script"] or None,
                "port": port,
                "model": extract_model(list(proc["argv"]), entry.get("model") or default_model),
                "state": "running" if role == "watchdog" else "listening",
                "detectedBy": "inventory",
            }
            if role != "watchdog" and port:
                spec = entry.get("health") or default_health
                auth = {"api_key_file": spec["apiKeyFile"]} if spec.get("apiKeyFile") else {}
                health = health_check(int(port), str(spec.get("path", "/v1/models")),
                                      int(spec.get("timeoutMs", 750)), **auth)
                record["health"] = {"ok": health["ok"], "url": health["url"]}
                if health.get("model"):
                    record["model"] = health["model"]
                if health["ok"]:
                    record["state"] = "serving"
            claimed.add(pid)
            found.append(record)

    other = defaults.get("otherRuntime") or {}
    if other.get("enabled", True):
        interpreter = str(other.get("interpreter") or "^(python|python3)$")
        serve_hint = str(other.get("serveArgv") or "")
        for pid, owned in listeners.items():
            if pid in claimed:
                continue
            proc = procs.get(pid)
            if not proc:
                continue
            if not re.search(interpreter, str(proc["comm"])):
                continue
            if serve_hint and not re.search(serve_hint, str(proc["argvText"])):
                continue
            argv = list(proc["argv"])
            found.append({
                "name": str(other.get("label") or "other-runtime"),
                "label": proc["script"] or proc["comm"],
                "role": "server",
                "pid": pid,
                "command": proc["comm"],
                "script": proc["script"] or None,
                "port": owned[0]["port"],
                "model": extract_model(argv, default_model),
                "state": "listening",
                "detectedBy": "listener",
            })
            claimed.add(pid)

    found.sort(key=lambda row: (row.get("port") is None, row.get("port") or 0, str(row.get("name"))))
    return found


# ─── snapshot assembly ───────────────────────────────────────────────────────

def host_info() -> dict[str, object]:
    mac_os, mac_version, _machine = platform.mac_ver()
    sys = sysctl_read([
        "hw.model", "hw.ncpu", "hw.memsize", "machdep.cpu.brand_string",
        "hw.perflevel0.physicalcpu", "hw.perflevel1.physicalcpu",
        "kern.osproductversion",
    ])
    cores = sys.get("hw.ncpu")
    perf = sys.get("hw.perflevel0.physicalcpu")
    eff = sys.get("hw.perflevel1.physicalcpu")
    mem = sys.get("hw.memsize")
    return {
        "platform": "macos",
        "hostname": socket.gethostname(),
        "osVersion": f"macOS {sys.get('kern.osproductversion')}" if sys.get("kern.osproductversion")
                     else (f"macOS {mac_version}" if mac_version else mac_os),
        "arch": platform.machine(),
        "model": sys.get("hw.model"),
        "chip": sys.get("machdep.cpu.brand_string"),
        "cpuCores": int(cores) if cores and cores.isdigit() else None,
        "performanceCores": int(perf) if perf and perf.isdigit() else None,
        "efficiencyCores": int(eff) if eff and eff.isdigit() else None,
        "totalMemoryMB": int(round(int(mem) / MB)) if mem and mem.isdigit() else None,
    }


def parse_pmset_therm(text: str) -> dict[str, object]:
    """Expose pmset's last recorded events, never a Celsius measurement."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    state = "unknown"
    # pmset reports historical warning events as well as explicit no-event notes.
    levels = re.findall(r"(?:Thermal_Level(?:_Warning)?|thermal warning level)\s*[:=]\s*(\d+)", text, re.I)
    if levels:
        level = int(levels[-1])
        state = "nominal" if level == 0 else "slow" if level in (5, 100) else "trapped" if level in (10, 110) else "unknown"
    elif "No thermal warning level has been recorded" in text:
        state = "nominal"
    limits = re.findall(r"CPU_(?:Speed|Scheduler)_Limit\s*=\s*(\d+)", text)
    if state == "nominal" and any(int(limit) < 100 for limit in limits):
        state = "slow"
    return {"pressureState": state, "lastRecordedEvents": lines, "source": "pmset -g therm"}


class _ServeCaches:
    """Per-server TTL caches for static and slow-changing probes in `--serve` mode.

    Keeping caches on `SampleCache` (rather than module globals) ensures `--once`
    and unit tests calling `collect_snapshot()` directly always observe live data,
    while long-running daemons avoid redundant subprocesses and wakeups.
    """

    def __init__(self, *, battery_check=is_on_battery) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[float, object]] = {}
        self._battery_check = battery_check
        self._battery_at: float | None = None
        self._on_battery = False

    def on_battery(self) -> bool:
        now = time.monotonic()
        with self._lock:
            if self._battery_at is not None and (now - self._battery_at) < BATTERY_CHECK_TTL_S:
                return self._on_battery
        try:
            state = bool(self._battery_check())
        except Exception:
            state = False
        with self._lock:
            self._on_battery = state
            self._battery_at = now
        return state

    def effective_ttl(self, base_ttl: float) -> float:
        if base_ttl <= 0:
            return base_ttl
        return base_ttl * BATTERY_TTL_MULTIPLIER if self.on_battery() else base_ttl

    def get_or_compute(self, key: str, ttl: float | None, producer, *, max_battery_ttl: float | None = None):
        """Return cached value when within TTL (`ttl=None` means permanent)."""
        value, _age = self.get_or_compute_with_age(key, ttl, producer, max_battery_ttl=max_battery_ttl)
        return value

    def get_or_compute_with_age(self, key: str, ttl: float | None, producer, *, max_battery_ttl: float | None = None):
        """Return `(value, age_seconds)` for cached or freshly computed probe data."""
        now = time.monotonic()
        if ttl is None:
            limit = None
        else:
            limit = self.effective_ttl(ttl)
            if max_battery_ttl is not None and self.on_battery():
                limit = min(limit, max_battery_ttl)
        with self._lock:
            hit = self._entries.get(key)
            if hit is not None:
                at, value = hit
                age = max(0.0, now - at)
                if limit is None or age < limit:
                    return value, age
        value = producer()
        with self._lock:
            self._entries[key] = (time.monotonic(), value)
        return value, 0.0

    def invalidate(self, *keys: str) -> None:
        with self._lock:
            for key in keys:
                self._entries.pop(key, None)


def collect_snapshot(inventory: dict[str, object], *, allow_powermetrics: bool,
                     cpu_probe: CpuProbe | None = None,
                     network_probe: NetworkProbe | None = None,
                     storage_probe: StorageCategoryProbe | None = None,
                     procs: dict[int, dict[str, object]] | None = None,
                     listeners: dict[int, list[dict[str, object]]] | None = None,
                     elevated: bool | None = None,
                     smc_temperature_text: str | None = None,
                     caches: _ServeCaches | None = None) -> dict[str, object]:
    unavailable: list[dict[str, str]] = []
    started = time.time()

    try:
        load1, load5, load15 = os.getloadavg()
    except OSError:
        load1 = load5 = load15 = None
    if cpu_probe is not None:
        cpu = cpu_probe.sample() or {}
    elif (
        _can_use_native()
        and cpu_sample_psutil is _DEFAULT_CPU_PSUTIL
        and cpu_sample_iostat is _DEFAULT_CPU_IOSTAT
        and cpu_sample_top is _DEFAULT_CPU_TOP
    ):
        cpu = cpu_sample_mach_once() or cpu_sample_psutil() or cpu_sample_iostat() or cpu_sample_top() or {}
    else:
        cpu = (cpu_sample_psutil() or cpu_sample_iostat() or cpu_sample_top()) or {}
    usage = cpu.get("usagePercent")
    if usage is None:
        unavailable.append({"metric": "cpu.usage", "reason": "no CPU sample (top/psutil unavailable)"})
    per_core = cpu.get("perCorePercent")
    if per_core is None:
        unavailable.append({"metric": "cpu.perCore", "reason": "install psutil for per-core readings"})

    vm = None
    if _can_use_native():
        native = _get_native()
        if native is not None:
            vm = native.vm_stat()
    if vm is None:
        vm = parse_vm_stat(run(["vm_stat"], timeout=3.0))
    memsize = sysctl_read(["hw.memsize", "vm.swapusage", "vm.page_pageable_internal_count", "vm.page_pageable_external_count", "vm.page_free_count", "vm.page_wired_count", "vm.page_purgeable_count", "kern.memorystatus_vm_pressure_level"])
    gpu_bytes = (
        caches.get_or_compute("gpu_in_use_bytes", GPU_MEM_TTL_S, gpu_in_use_bytes)
        if caches is not None
        else gpu_in_use_bytes()
    )
    memory = unified_memory(vm, int(memsize.get("hw.memsize") or 0), memsize, gpu_bytes)
    if gpu_share_mb(gpu_bytes, memory["used"]) is None:
        unavailable.append({"metric": "memory.gpu", "reason": "GPU driver memory (ioreg IOAccelerator) unavailable or implausible"})
    memory["swap"] = parse_swap_usage(memsize.get("vm.swapusage"))
    memory["source"] = "vm_stat"

    cached_iface = (
        caches.get_or_compute(
            "default_interface",
            DEFAULT_IFACE_TTL_S,
            default_interface,
            max_battery_ttl=DEFAULT_IFACE_TTL_S,
        )
        if caches is not None
        else None
    )
    network, network_notes = network_stats(network_probe, iface_override=cached_iface)
    for note in network_notes:
        unavailable.append({"metric": "network", "reason": note})
    reachability = (
        caches.get_or_compute("reachability", REACHABILITY_TTL_S, probe_reachability)
        if caches is not None
        else probe_reachability()
    )
    if network is not None:
        network["reachability"] = reachability

    if caches is not None and allow_powermetrics:
        def _sample_gpu():
            blk, gaps = gpu_stats(allow_powermetrics)
            text = str(blk.pop("_powermetricsText", "") or "")
            return blk, gaps, text

        (cached_gpu, cached_gaps, power_text), pm_age = caches.get_or_compute_with_age(
            "powermetrics",
            POWERMETRICS_TTL_S,
            _sample_gpu,
            max_battery_ttl=POWERMETRICS_BATTERY_TTL_S,
        )
        gpu = dict(cached_gpu)
        gpu["sampleAgeSeconds"] = round(pm_age, 2)
        gpu_unavailable = list(cached_gaps)
    else:
        gpu, gpu_unavailable = gpu_stats(allow_powermetrics)
        power_text = str(gpu.pop("_powermetricsText", "") or "")
    unavailable.extend(gpu_unavailable)
    if elevated is None:
        elevated = os.geteuid() == 0
    # Ordinary users stay on the honesty path even if SMC is readable without
    # root. Only an elevated process (the LaunchDaemon) publishes die temperatures.
    temps = resolve_die_temperatures(
        power_text, elevated=elevated, smc_text=smc_temperature_text,
    )
    cpu_temp = temps["cpuCelsius"] if elevated else None
    gpu_temp = temps["gpuCelsius"] if elevated else None
    if not elevated:
        temperature_reason = "requires root for powermetrics" if not allow_powermetrics else "temperature is not reported by powermetrics"
        for metric in ("cpu.temperature", "gpu.temperature"):
            unavailable.append({"metric": metric, "reason": temperature_reason})
    else:
        if cpu_temp is None:
            unavailable.append({"metric": "cpu.temperature", "reason": "temperature is not reported by powermetrics"})
        if gpu_temp is None:
            unavailable.append({"metric": "gpu.temperature", "reason": "temperature is not reported by powermetrics"})
    thermal = (
        caches.get_or_compute("thermal", THERMAL_TTL_S, lambda: parse_pmset_therm(run(["pmset", "-g", "therm"], timeout=3.0)))
        if caches is not None
        else parse_pmset_therm(run(["pmset", "-g", "therm"], timeout=3.0))
    )
    if thermal["pressureState"] == "unknown":
        unavailable.append({"metric": "thermal.pressureState", "reason": "pmset returned no recognized thermal state"})

    def _probe_runtimes():
        try:
            return detect_runtimes(
                inventory,
                procs if procs is not None else list_processes(),
                listeners if listeners is not None else listening_sockets(),
            ), True
        except Exception:
            return None, False

    if caches is not None and procs is None and listeners is None:
        runtimes, runtimes_ok = caches.get_or_compute("runtimes", RUNTIMES_TTL_S, _probe_runtimes)
    else:
        runtimes, runtimes_ok = _probe_runtimes()
    if not runtimes_ok:
        unavailable.append({"metric": "runtimes", "reason": "process or listener inventory could not be read"})

    if caches is not None:
        boot = caches.get_or_compute(
            "boot_time", None, lambda: parse_boot_time(sysctl_read(["kern.boottime"]).get("kern.boottime")),
        )
    else:
        boot = parse_boot_time(sysctl_read(["kern.boottime"]).get("kern.boottime"))
    uptime = int(max(0, time.time() - boot)) if boot else None
    if uptime is None:
        unavailable.append({"metric": "uptime", "reason": "kern.boottime unreadable"})

    raw_disks = (
        caches.get_or_compute("disks", DISK_STATS_TTL_S, disk_stats)
        if caches is not None
        else disk_stats()
    )
    disks = [dict(d) for d in raw_disks]
    if storage_probe is not None:
        notify = getattr(storage_probe, "notify_activity", None)
        if notify is not None:
            notify(disks)
    volumes = storage_probe.sample() if storage_probe else None
    if volumes:
        by_volume = {v.get("volume"): v for v in volumes if isinstance(v, dict)}
        for disk in disks:
            scanned = by_volume.get(disk.get("label")) or {}
            cats = scanned.get("categories")
            if not cats:
                continue
            # A different disk mounted at the same path must not inherit the
            # previous disk's breakdown until the next scan.
            # Compare against the device df reported for this row, so a swap
            # after df ran cannot pair the new disk's scan with the old row.
            dev = scanned.get("dev")
            if dev is None or _df_row_dev(str(disk.get("device")), str(disk.get("label"))) != dev:
                continue
            # System Data is the residual: whatever df counts as used on that
            # volume that the category scan could not attribute. Restricted
            # categories still carry their partial numbers, so the residual
            # never hides them.
            measured = sum(int(c.get("megabytes") or 0) for c in cats)
            disk["categories"] = [
                *cats,
                {"id": "systemData", "megabytes": max(0, int(disk["used"]) - measured)},
            ]
    host = (
        caches.get_or_compute("host_info", None, host_info)
        if caches is not None
        else host_info()
    )
    return {
        "schema": SCHEMA,
        "agentVersion": AGENT_VERSION,
        "collectedAt": int(started),
        "collectMs": int(round((time.time() - started) * 1000)),
        "uptimeSeconds": uptime,
        "bootTime": boot,
        "host": host,
        "cpu": {
            "usagePercent": usage,
            "temperature": cpu_temp,
            "temperatureUnit": "celsius" if cpu_temp is not None else None,
            "temperatureSource": temps["cpuSource"] if cpu_temp is not None else None,
            "perCorePercent": per_core,
            "loadAverage": [load1, load5, load15],
            "source": cpu.get("source"),
        },
        "memory": memory,
        "disks": disks,
        "network": network,
        "gpu": {
            **gpu,
            "temperature": gpu_temp,
            "temperatureUnit": "celsius" if gpu_temp is not None else None,
            "temperatureSource": temps["gpuSource"] if gpu_temp is not None else None,
        },
        "thermal": thermal,
        "runtimes": runtimes,
        "unavailable": unavailable,
    }


_DEFAULT_COLLECT_SNAPSHOT = collect_snapshot


# ─── serving ─────────────────────────────────────────────────────────────────

def collecting_snapshot() -> dict[str, object]:
    return {
        "status": "pending",
        "reason": "metrics collection still running or unavailable",
    }


class SampleCache:
    """One sample shared by all requests inside the TTL, so a poll storm costs one collect.

    Collection does not hold the request lock. A probe that is still running
    serves the previous sample (or a short collecting snapshot) so /metrics
    cannot wedge behind one blocked command. Interface byte counters ride
    NetworkProbe, so even a served-stale sample carries counters that advance
    between the server's polls. On MacBook battery power, the default TTL
    automatically stretches to `BATTERY_SAMPLE_TTL_S` to save energy.
    """

    def __init__(self, inventory: dict[str, object], allow_powermetrics: bool,
                 cpu_probe: CpuProbe | None = None, network_probe: NetworkProbe | None = None,
                 storage_probe: StorageCategoryProbe | None = None,
                 ttl: float = SAMPLE_TTL_S):
        self._inventory = inventory
        self._allow_powermetrics = allow_powermetrics
        self._cpu_probe = cpu_probe
        self._network_probe = network_probe
        self._storage_probe = storage_probe
        self._ttl = ttl
        self._caches = _ServeCaches()
        self._lock = threading.Lock()
        self._sample: dict[str, object] | None = None
        self._at = 0.0
        self._worker = None

    def _effective_ttl(self) -> float:
        if self._ttl == SAMPLE_TTL_S and self._caches.on_battery():
            return BATTERY_SAMPLE_TTL_S
        return self._ttl

    def _response(self) -> dict[str, object]:
        if self._sample is None:
            return collecting_snapshot()
        age = max(0, time.monotonic() - self._at)
        stale = age >= self._effective_ttl()
        response = {**self._sample, "sampleAgeSeconds": age, "sampleStale": stale}
        response = self._overlay_network_counters(response)
        gpu = response.get("gpu")
        if isinstance(gpu, dict) and isinstance(gpu.get("sampleAgeSeconds"), (int, float)):
            response = {
                **response,
                "gpu": {**gpu, "sampleAgeSeconds": round(float(gpu["sampleAgeSeconds"]) + age, 2)},
            }
        if stale:
            response["unavailable"] = [
                *self._sample.get("unavailable", []),
                {"metric": "agent.sample", "reason": "last sample is stale; refresh running or unavailable"},
            ]
        return response

    def _overlay_network_counters(self, response: dict[str, object]) -> dict[str, object]:
        """Stamp the probe's latest byte counters onto the served sample.

        The cached sample can be seconds old (serve-stale while a build runs),
        and a server polling network faster than the build diffs the same
        counters twice into a measured 0 B/s. The probe's read is never older
        than its interval, so every response carries moving counters. The
        cached sample itself is left untouched — responses are fresh dicts.
        """
        probe = self._network_probe
        network = response.get("network")
        if probe is None or not isinstance(network, dict):
            return response
        interfaces = network.get("interfaces")
        if not isinstance(interfaces, list) or not interfaces or not isinstance(interfaces[0], dict):
            return response
        counters = probe.counters_for(interfaces[0].get("name"))
        if counters is None:
            return response
        primary = dict(interfaces[0])
        primary["rxBytes"] = counters["rxBytes"]
        primary["txBytes"] = counters["txBytes"]
        network = {**network, "interfaces": [primary, *interfaces[1:]]}
        return {**response, "network": network}

    def _collect(self) -> None:
        try:
            kwargs: dict[str, object] = {
                "allow_powermetrics": self._allow_powermetrics,
                "cpu_probe": self._cpu_probe,
                "network_probe": self._network_probe,
                "storage_probe": self._storage_probe,
            }
            if collect_snapshot is _DEFAULT_COLLECT_SNAPSHOT:
                kwargs["caches"] = self._caches
            sample = collect_snapshot(self._inventory, **kwargs)
        except Exception:
            sample = None
        with self._lock:
            if isinstance(sample, dict):
                self._sample = sample
                self._at = time.monotonic()
            self._worker = None

    def get(self, force: bool = False) -> dict[str, object]:
        if force:
            # Forced rereads (e.g. after interface switch or collector anomaly)
            # must bypass cached route and powermetrics readings.
            self._caches.invalidate("default_interface", "powermetrics")
        with self._lock:
            now = time.monotonic()
            ttl = self._effective_ttl()
            fresh = self._sample is not None and now - self._at < ttl
            if not force and fresh:
                response = self._response()
            elif self._worker is not None:
                return self._response()
            else:
                response = None
                worker = threading.Thread(target=self._collect, name="metrics-collect", daemon=True)
                self._worker = worker
                worker.start()

        if response is not None:
            if self._storage_probe is not None:
                touch = getattr(self._storage_probe, "touch_activity", None)
                if touch is not None:
                    touch()
            return response

        worker.join(COLLECT_DEADLINE_S)
        with self._lock:
            return self._response()


class Handler(BaseHTTPRequestHandler):
    cache: SampleCache  # set on the subclass below
    control = None  # RuntimeControl, or None when the catalog module is absent
    server_version = "sparkdash-mac-agent/" + AGENT_VERSION

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        path, _, query = self.path.partition("?")
        if path == "/metrics":
            force = "fresh=1" in query.split("&") if query else False
            payload = self.cache.get(force=force)
            self._json(payload, status=200 if payload.get("schema") == SCHEMA else 503)
        elif path == "/health":
            self._json({"ok": True, "schema": SCHEMA, "agentVersion": AGENT_VERSION})
        elif path == "/control":
            self._control_status()
        else:
            self.send_error(404, "unknown path")

    def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
        path = self.path.split("?", 1)[0]
        if path == "/control/start":
            self._control_action("start")
        elif path == "/control/stop":
            self._control_action("stop")
        else:
            self.send_error(404, "unknown path")

    def _root_control_refusal(self) -> dict[str, object] | None:
        # The privileged collector is the same script. It must not launch
        # anything, even if a control object was injected by mistake.
        if os.geteuid() != 0:
            return None
        reason = "privileged collector cannot launch user runtimes"
        return {
            "schema": CONTROL_SCHEMA,
            "ok": False,
            "control": "denied",
            "reason": reason,
            "error": reason,
            "serving": None,
            "servingError": None,
            "targets": [],
        }

    def _control_status(self) -> None:
        refused = self._root_control_refusal()
        if refused is not None:
            self._json(refused)
            return
        if self.control is None:
            reason = "runtime control is not installed on this agent"
            self._json({
                "schema": CONTROL_SCHEMA,
                "control": "disabled",
                "reason": reason,
                "serving": None,
                "servingError": None,
                "targets": [],
            })
            return
        payload = self.control.status(self.headers)
        # An unauthorized status read reports neither the catalog nor the
        # serving list, so it must not answer 200.
        self._json(payload, status=403 if payload.get("control") == "denied" else 200)

    def _control_action(self, action: str) -> None:
        refused = self._root_control_refusal()
        if refused is not None:
            self._json(refused, status=403)
            return
        if self.control is None:
            reason = "runtime control is not installed on this agent"
            self._json({
                "schema": CONTROL_SCHEMA,
                "ok": False,
                "control": "disabled",
                "reason": reason,
                "error": reason,
                "serving": None,
                "servingError": None,
                "targets": [],
            }, status=403)
            return
        body, error = self._read_json_object()
        if error:
            self._json({
                "schema": CONTROL_SCHEMA,
                "ok": False,
                "control": "ready",
                "reason": error,
                "error": error,
                "serving": None,
                "servingError": None,
                "targets": [],
            }, status=400)
            return
        status, payload = self.control.act(action, self.headers, body)
        self._json(payload, status=status)

    def _read_json_object(self) -> tuple[dict | None, str | None]:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            return None, "control request has a bad Content-Length"
        if length < 0 or length > 8192:
            return None, "control request body is too large"
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}, None
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            return None, f"control request is not JSON: {exc}"
        if not isinstance(data, dict):
            return None, "control request must be a JSON object"
        return data, None

    def _json(self, payload: dict[str, object], status: int = 200) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):  # silence request logging
        return


def make_handler(cache: SampleCache, control=None):
    return type("SparkdashHandler", (Handler,), {"cache": cache, "control": control})


def build_runtime_control(inventory: dict[str, object], catalog_path: Path):
    """User-agent control object. Import failure leaves metrics serving intact."""
    try:
        from runtime_control import RuntimeControl, load_control_catalog, run_control_command
    except ImportError:
        return None
    catalog, load_error = load_control_catalog(catalog_path)

    def probe():
        return detect_runtimes(inventory, list_processes(), listening_sockets())

    return RuntimeControl(
        catalog,
        token=os.environ.get("SPARKDASH_MAC_CONTROL_TOKEN", ""),
        euid=os.geteuid(),
        load_error=load_error,
        probe_serving=probe,
        runner=run_control_command,
    )


def serve(host: str, port: int, cache: SampleCache, control=None) -> None:
    httpd = ThreadingHTTPServer((host, port), make_handler(cache, control))
    print(f"sparkdash-mac-agent listening on http://{host}:{port}/metrics", file=sys.stderr, flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="sparkDash Mac node agent")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="print one JSON snapshot and exit")
    mode.add_argument("--serve", action="store_true", help="serve /metrics over HTTP (launchd)")
    mode.add_argument("--setup-fda", action="store_true",
                      help="show the exact Full Disk Access target and open System Settings")
    parser.add_argument("--host", default=DEFAULT_HOST, help="bind address for --serve")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="bind port for --serve")
    parser.add_argument("--config", default=os.environ.get("SPARKDASH_RUNTIMES", str(DEFAULT_INVENTORY)),
                        help="runtime inventory JSON")
    parser.add_argument("--control", default=os.environ.get("SPARKDASH_MAC_CONTROL", str(DEFAULT_CONTROL)),
                        help="runtime control catalog JSON; missing means control is unavailable")
    parser.add_argument("--powermetrics", action="store_true",
                        help="attempt powermetrics even when not root (needs sudo -n)")
    parser.add_argument("--storage-categories", action="store_true",
                        help="enable Apple-style disk category scans (default: from inventory JSON)")
    parser.add_argument("--no-open", action="store_true",
                        help="with --setup-fda, print target and folder access without opening UI")
    parser.add_argument("--sample-interval", type=float, default=SAMPLE_TTL_S,
                        help="background CPU sampling interval for --serve")
    parser.add_argument("--pretty", action="store_true", help="indent --once output")
    args = parser.parse_args(argv)

    if args.setup_fda:
        return setup_fda(open_ui=False if args.no_open else None)

    inventory = load_inventory(Path(args.config))
    allow_powermetrics = args.powermetrics or os.geteuid() == 0
    storage_cfg = storage_category_config(inventory, cli_enabled=args.storage_categories)
    storage_probe = StorageCategoryProbe(config=storage_cfg) if storage_cfg is not None else None

    if args.serve:
        cpu_probe = CpuProbe(interval=args.sample_interval)
        cpu_probe.start()
        network_probe = NetworkProbe()
        network_probe.start()
        if storage_probe is not None:
            storage_probe.start()
        try:
            serve(
                args.host,
                args.port,
                SampleCache(inventory, allow_powermetrics, cpu_probe, network_probe, storage_probe),
                build_runtime_control(inventory, Path(args.control)),
            )
        finally:
            network_probe.stop()
            cpu_probe.stop()
            if storage_probe is not None:
                storage_probe.stop()
        return 0

    snapshot = collect_snapshot(inventory, allow_powermetrics=allow_powermetrics,
                                storage_probe=storage_probe)
    json.dump(snapshot, sys.stdout, indent=2 if args.pretty else None, sort_keys=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
