#!/usr/bin/env python3
"""Apple Silicon CPU and GPU temperatures over AppleSMC, for a sparkDash Mac unit.

Runs unprivileged over SSH; nothing here needs root (AppleSMC reads do not, only
writes do). No sudo, no password, no file left on the remote.

powermetrics is not a candidate: on Apple Silicon it prints no die temperature at
all, not even as root with every sampler enabled -- its `thermal` sampler only
reports a pressure label. The temperatures live in AppleSMC.

Key groups follow agents/macos/sparkdash_mac_agent.py: Tp/Te/Ts are the CPU
clusters, Tg is the GPU. Each group reports the mean of its in-band float
sensors, matching that agent's average.

Nothing is invented. A key that yields no value, or a value outside the plausible
band, is dropped rather than reported as zero, and a source that produces nothing
leaves its field absent so the caller keeps showing "unavailable".

Caveat worth stating: no Apple Silicon chip exposes a sensor literally named
"CPU temperature" or "GPU temperature". These are means over the groups the SMC
key naming implies, which is why different monitoring apps disagree.
"""
import ctypes
import ctypes.util
import json
import struct
import sys

PLAUSIBLE_MIN = 0.0
PLAUSIBLE_MAX = 150.0
SMC_READ_KEY = 9
SMC_READ_VALUE = 5
SMC_KEY_NAME = 8
SMC_SELECTOR = 2
SMC_KEY_COUNT = "#KEY"
CPU_PREFIXES = ("Tp", "Te", "Ts")
GPU_PREFIXES = ("Tg",)
TEMPERATURE_SOURCE = "smc"
FLOAT_TYPE = b"flt "

_u8, _u16, _u32 = ctypes.c_uint8, ctypes.c_uint16, ctypes.c_uint32


class SMCKeyInfo(ctypes.Structure):
    _fields_ = [("data_size", _u32), ("data_type", _u32), ("data_attributes", _u8)]


class SMCPLimitData(ctypes.Structure):
    _fields_ = [
        ("version", _u16), ("length", _u16),
        ("cpu_p_limit", _u32), ("gpu_p_limit", _u32), ("mem_p_limit", _u32),
    ]


class SMCKeyVers(ctypes.Structure):
    _fields_ = [
        ("major", _u8), ("minor", _u8), ("build", _u8),
        ("reserved", _u8), ("release", _u16),
    ]


class SMCParamData(ctypes.Structure):
    """Must be exactly 80 bytes: IOConnectCallStructMethod copies by size."""

    _fields_ = [
        ("key", _u32), ("vers", SMCKeyVers), ("p_limit_data", SMCPLimitData),
        ("key_info", SMCKeyInfo), ("result", _u8), ("status", _u8),
        ("data8", _u8), ("data32", _u32), ("bytes", _u8 * 32),
    ]


def _load(name):
    path = ctypes.util.find_library(name)
    if not path:
        raise RuntimeError("cannot locate library: %s" % name)
    return ctypes.cdll.LoadLibrary(path)


io = _load("IOKit")
io.IOServiceMatching.argtypes = [ctypes.c_char_p]
io.IOServiceMatching.restype = ctypes.c_void_p
io.IOServiceGetMatchingService.argtypes = [ctypes.c_uint, ctypes.c_void_p]
io.IOServiceGetMatchingService.restype = ctypes.c_uint
io.IOServiceOpen.argtypes = [ctypes.c_uint, ctypes.c_uint, _u32, ctypes.POINTER(ctypes.c_uint)]
io.IOServiceOpen.restype = ctypes.c_int
io.IOServiceClose.argtypes = [ctypes.c_uint]
io.IOServiceClose.restype = ctypes.c_int
io.IOObjectRelease.argtypes = [ctypes.c_uint]
io.IOConnectCallStructMethod.argtypes = [
    ctypes.c_uint, _u32, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
]
io.IOConnectCallStructMethod.restype = ctypes.c_int

PARAM_SIZE = ctypes.sizeof(SMCParamData)


def _temperatures():
    """({"cpu": [floats], "gpu": [floats]}, error_string)."""
    if PARAM_SIZE != 80:
        return {}, "SMCParamData is %d bytes, expected 80" % PARAM_SIZE
    service = io.IOServiceGetMatchingService(0, io.IOServiceMatching(b"AppleSMC"))
    if not service:
        return {}, "no AppleSMC service"
    try:
        task_port = ctypes.c_uint.in_dll(io, "mach_task_self_").value
        conn = ctypes.c_uint(0)
        rc = io.IOServiceOpen(service, task_port, 0, ctypes.byref(conn))
        if rc != 0:
            return {}, "IOServiceOpen failed rc=%d" % rc
        try:
            def call(data):
                out = SMCParamData()
                olen = ctypes.c_size_t(PARAM_SIZE)
                err = io.IOConnectCallStructMethod(
                    conn.value, SMC_SELECTOR, ctypes.byref(data), PARAM_SIZE, ctypes.byref(out), ctypes.byref(olen)
                )
                return None if err or out.result else out

            def key_id(name):
                return int.from_bytes(name.encode("ascii"), "big")

            def read_info(name):
                out = call(SMCParamData(data8=SMC_READ_KEY, key=key_id(name)))
                return None if out is None else out.key_info

            def read_float(name, info):
                out = call(SMCParamData(data8=SMC_READ_VALUE, key=key_id(name), key_info=info))
                if out is None or info.data_size < 4:
                    return None
                value = struct.unpack("<f", bytes(out.bytes[:4]))[0]
                return value if PLAUSIBLE_MIN < value < PLAUSIBLE_MAX else None

            count_info = read_info(SMC_KEY_COUNT)
            count_out = call(SMCParamData(data8=SMC_READ_VALUE, key=key_id(SMC_KEY_COUNT), key_info=count_info))
            total = 0
            if count_out is not None and count_info is not None and count_info.data_size >= 4:
                total = int.from_bytes(bytes(count_out.bytes[:4]), "big")

            cpu, gpu = [], []
            for index in range(total):
                named = call(SMCParamData(data8=SMC_KEY_NAME, data32=index))
                if named is None:
                    continue
                try:
                    name = named.key.to_bytes(4, "big").decode("latin1")
                except (UnicodeDecodeError, OverflowError):
                    continue
                if len(name) != 4 or not name.startswith("T"):
                    continue
                info = read_info(name)
                if info is None or info.data_size != 4 or info.data_type.to_bytes(4, "big") != FLOAT_TYPE:
                    continue
                value = read_float(name, info)
                if value is None:
                    continue
                if name.startswith(CPU_PREFIXES):
                    cpu.append(value)
                elif name.startswith(GPU_PREFIXES):
                    gpu.append(value)
            return {"cpu": cpu, "gpu": gpu}, ""
        finally:
            io.IOServiceClose(conn.value)
    finally:
        io.IOObjectRelease(service)


def _summary(values):
    if not values:
        return None
    return {
        "celsius": round(sum(values) / len(values), 2),
        "min": round(min(values), 2),
        "max": round(max(values), 2),
        "sensors": len(values),
        "source": TEMPERATURE_SOURCE,
    }


def collect():
    result = {"ok": True}
    smc, error = {}, ""
    try:
        smc, error = _temperatures()
    except Exception as exc:  # boundary: report it, never guess a value
        error = "%s: %s" % (type(exc).__name__, exc)
    if error:
        result["errors"] = ["smc: %s" % error]
    cpu = _summary(smc.get("cpu") or [])
    if cpu:
        result["cpu"] = cpu
    gpu = _summary(smc.get("gpu") or [])
    if gpu:
        result["gpu"] = gpu
    if not cpu and not gpu:
        result["ok"] = False
        result.setdefault("errors", []).append("no AppleSMC temperature sensor produced a reading")
    return result


if __name__ == "__main__":
    try:
        payload = collect()
    except Exception as exc:
        payload = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    json.dump(payload, sys.stdout, ensure_ascii=False, separators=(",", ":"))
    sys.stdout.write("\n")
    sys.exit(0 if payload.get("ok") else 1)