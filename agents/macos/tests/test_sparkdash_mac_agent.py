"""Unit tests for the Mac node agent (stdlib unittest, no third-party deps).

Run:  python3 -m unittest discover -s agents/macos/tests
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import plistlib
import stat
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parents[1]
FIXTURES = ROOT / "server" / "collectors" / "__tests__" / "fixtures" / "mac"

spec = importlib.util.spec_from_file_location("mac_agent", HERE / "sparkdash_mac_agent.py")
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
install_spec = importlib.util.spec_from_file_location("privileged_install", HERE / "privileged_collector_install.py")
installer = importlib.util.module_from_spec(install_spec)
install_spec.loader.exec_module(installer)

INVENTORY = json.loads((HERE / "runtimes.json").read_text("utf-8"))


def fixture(name: str) -> str:
    return (FIXTURES / name).read_text("utf-8")


def netstat_text(rx: int, tx: int) -> str:
    """A `netstat -ib -I <iface>` link row with the given byte counters."""
    return (
        "Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll\n"
        f"en1        1500  <Link#9>    ab:cd:ef:00:11    100     0   {rx}     90     0   {tx}     0\n"
    )


def proc(pid: int, argv: str, ppid: int = 1) -> dict:
    argv_list = argv.split()
    return {
        "pid": pid,
        "ppid": ppid,
        "argv": argv_list,
        "argvText": argv,
        "comm": agent._basename(argv_list[0]),
        "script": agent._script_identity(argv_list),
    }


def owned(pid: int, port: int) -> dict[int, list[dict]]:
    return {pid: [{"port": port, "address": f"*:{port}"}]}


def ok(port: int, model: str | None = None) -> dict:
    return {port: {"ok": True, "url": f"http://127.0.0.1:{port}/v1/models", "model": model}}


class InventoryDetectionTests(unittest.TestCase):
    """Detection is driven by the inventory file, not by names baked into code."""

    def setUp(self):
        self._real_health = agent.health_check

    def tearDown(self):
        agent.health_check = self._real_health

    def detect(self, procs, ports, health: dict | None = None):
        mapping = health or {}
        agent.health_check = lambda port, path, timeout: mapping.get(
            port, {"ok": False, "url": f"http://127.0.0.1:{port}{path}"}
        )
        return agent.detect_runtimes(INVENTORY, procs, ports)

    def test_tensorfold_matches_on_executable_and_port_with_the_argv_model(self):
        procs = {2302: proc(
            2302,
            "/Users/dev/.venv/bin/python /Users/dev/.venv/bin/tensorfold serve "
            "Vontra/Qwen3.8-27B-MLX-4bit --context 131072 --port 8300 --host 0.0.0.0",
        )}
        found = self.detect(procs, owned(2302, 8300), health=ok(8300, "qwen3.8-27b"))
        self.assertEqual(len(found), 1)
        row = found[0]
        self.assertEqual(row["name"], "tensorfold")
        self.assertEqual(row["port"], 8300)
        self.assertEqual(row["state"], "serving")
        # The API's own id is what clients call, so it wins over argv.
        self.assertEqual(row["model"], "qwen3.8-27b")

    def test_variant_entry_wins_over_its_catch_all_parent(self):
        procs = {10: proc(
            10,
            "/opt/homebrew/opt/splash/libexec/python/bin/python3 -u "
            "/opt/homebrew/opt/splash/libexec/server/server.py "
            "/models/incoai/Qwen3.6-35B-A3B-Splash/target "
            "--model incoai/Qwen3.6-35B-A3B-Splash --port 8100",
        )}
        found = self.detect(procs, owned(10, 8100), health=ok(8100))
        self.assertEqual([row["name"] for row in found], ["splash-35b"])
        self.assertEqual(found[0]["model"], "incoai/Qwen3.6-35B-A3B-Splash")

    def test_splash_public_launcher_matches_cellar_binary_and_current_model(self):
        model = "bottlecapai/ThinkingCap-Qwen3.8-27B-MLX-4bit-DWQ"
        procs = {35930: proc(35930,
            "/opt/homebrew/Cellar/splash/1.4.0/libexec/python/bin/python3 -u -P -m server.server "
            f"--model {model} --binary /opt/homebrew/Cellar/splash/1.4.0/libexec/engine/splash --port 8100")}
        found = self.detect(procs, owned(35930, 8100), health=ok(8100, model))
        self.assertEqual(found[0]["name"], "splash")
        self.assertEqual(found[0]["model"], model)

    def test_mtplx_module_server_is_a_model_runtime_not_the_mux(self):
        model = "Youssofal/Qwen3.8-27B-MTPLX-Optimized-Speed"
        procs = {351: proc(351, f"/opt/homebrew/bin/python3 -P -m mtplx.server.openai --model {model} --port 8210")}
        found = self.detect(procs, owned(351, 8210), health=ok(8210, model))
        self.assertEqual(found[0]["name"], "mtplx-27b")

    def test_native_omlx_server_matches_its_listener(self):
        found = self.detect({777: proc(777, "omlx-server")}, owned(777, 8000), health=ok(8000, "model"))
        self.assertEqual(found[0]["name"], "omlx")

    def test_listener_without_a_matching_entry_is_other_runtime(self):
        # A Python server nobody catalogued keeps its own name; it is never
        # renamed into a catalogued engine.
        procs = {77: proc(77, "/usr/bin/python3 /opt/experiment/infer.py --port 9099")}
        found = self.detect(procs, owned(77, 9099))
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["name"], "other-runtime")
        self.assertEqual(found[0]["label"], "infer.py")
        self.assertEqual(found[0]["port"], 9099)
        self.assertEqual(found[0]["detectedBy"], "listener")

    def test_processes_that_are_not_serving_are_skipped(self):
        procs = {
            78: proc(78, "/usr/bin/python3 /usr/local/bin/serve_helper.py"),  # no listener
            79: proc(79, "/usr/bin/python3 -c print(1)"),                     # listener, not serving
        }
        self.assertEqual(self.detect(procs, owned(79, 9100)), [])

    def test_watchdog_entry_reports_running_without_a_health_probe(self):
        procs = {90: proc(90, "/bin/zsh /Users/dev/projects/dwarfstar/ds4-serve.sh")}
        found = self.detect(procs, {})
        self.assertEqual([row["name"] for row in found], ["ds4-serve"])
        self.assertEqual(found[0]["state"], "running")
        self.assertNotIn("health", found[0])

    def test_engine_that_does_not_own_its_port_is_not_reported(self):
        # A server binary that lost its listener (still loading, or wedged) must
        # not be reported as serving on a port it does not own.
        procs = {91: proc(91, "/Users/dev/models/ds4-server --host 0.0.0.0 --port 8000")}
        self.assertEqual(self.detect(procs, owned(91, 8123)), [])

    def test_inventory_is_the_only_name_source(self):
        procs = {92: proc(92, "/opt/venv/bin/python /opt/venv/bin/omlx --port 8000")}
        found = self.detect(procs, owned(92, 8000), health=ok(8000, "Qwen3.8-27B-4bit"))
        self.assertEqual(found[0]["name"], "omlx")
        self.assertEqual(found[0]["model"], "Qwen3.8-27B-4bit")

    def test_inventory_lists_the_engines_the_owner_starts(self):
        names = {entry["name"] for entry in INVENTORY["runtimes"]}
        for expected in ("omlx", "qflash", "splash", "splash-27b", "splash-35b", "ds4",
                         "ds4-serve", "mtplx", "mtplx-27b", "mtplx-35b", "mtplx-flash",
                         "tensorfold"):
            self.assertIn(expected, names)

    def test_agent_processes_are_excluded_from_both_matching_paths(self):
        procs = {
            500: proc(500, "/usr/bin/python3 /Users/dev/sparkdash_mac_agent.py --serve --port 8790"),
            501: proc(501, "/usr/bin/python3 -I /Library/Application Support/ai.onyx.sparkdash-mac-agent/sparkdash_mac_agent.py --serve --port 8791"),
            502: proc(502, "/usr/bin/python3 /opt/infer.py --port 9099 --model private/model"),
        }
        listeners = {**owned(500, 8790), **owned(501, 8791), **owned(502, 9099)}
        self.assertEqual([row["pid"] for row in self.detect(procs, listeners)], [502])
        inventory = {"runtimes": [{"name": "agent", "exe": "sparkdash_mac_agent", "role": "watchdog"}]}
        self.assertEqual([row["pid"] for row in agent.detect_runtimes(inventory, procs, listeners)], [502])

    def test_elevated_runtime_scope_covers_inventory_watchdogs_and_unknowns(self):
        procs = {}
        listeners = {}
        for uid in (501, 502):
            for offset, argv, port in (
                (0, "/usr/bin/python3 /opt/infer.py --port 9099 --model private/model", 9099),
                (1, "/usr/bin/python /opt/tensorfold serve model/id --port 8300", 8300),
                (2, "/bin/zsh /opt/ds4-serve.sh", None),
            ):
                pid = uid * 10 + offset
                procs[pid] = {**proc(pid, argv), "uid": uid}
                if port:
                    listeners.update(owned(pid, port))
        with patch.object(agent.os, "geteuid", return_value=0), patch.object(
            agent.os, "stat", return_value=SimpleNamespace(st_uid=501)
        ):
            found = self.detect(procs, listeners)
        self.assertEqual({row["pid"] for row in found}, {5010, 5011, 5012})
        with patch.object(agent.os, "geteuid", return_value=501):
            self.assertEqual(len(self.detect(procs, listeners)), 6)
        for console in (SimpleNamespace(st_uid=0), OSError("no console")):
            with patch.object(agent.os, "geteuid", return_value=0), patch.object(
                agent.os, "stat", **({"side_effect": console} if isinstance(console, OSError) else {"return_value": console})
            ):
                self.assertEqual(self.detect(procs, listeners), [])

    def test_process_ownership_is_parsed_with_the_full_command(self):
        with patch.object(agent, "run", return_value="10 1 501 /usr/bin/python3 /opt/infer.py --model one/two\n11 1 502 /bin/zsh /opt/ds4-serve.sh\n"):
            procs = agent.list_processes()
        self.assertEqual(procs[10]["uid"], 501)
        self.assertEqual(procs[11]["uid"], 502)
        self.assertEqual(procs[10]["script"], "infer.py")
        self.assertEqual(agent.extract_model(procs[10]["argv"], {"flags": ["--model"]}), "one/two")


class ModelExtractionTests(unittest.TestCase):
    def test_flag_then_positional(self):
        flags_only = {"flags": ["--model"], "positional": False}
        self.assertEqual(
            agent.extract_model(["engine", "--model", "a/b", "--port", "1"], flags_only), "a/b"
        )
        self.assertEqual(agent.extract_model(["engine", "--model=a/b"], flags_only), "a/b")
        self.assertIsNone(agent.extract_model(["engine", "--port", "1"], flags_only))
        self.assertEqual(
            agent.extract_model(["engine", "serve", "Vontra/Qwen3.8-27B-MLX-4bit"],
                                {"flags": [], "positional": True}),
            "Vontra/Qwen3.8-27B-MLX-4bit",
        )

    def test_a_long_path_collapses_to_its_last_two_parts(self):
        self.assertEqual(agent._display_model("/models/incoai/Qwen3.6-35B-Splash/target"),
                         "Qwen3.6-35B-Splash/target")


class ParsingTests(unittest.TestCase):
    """Shared arithmetic with the SSH collector: same fixture, same numbers."""

    def test_physical_memory_and_pressure_use_native_counters(self):
        vm = agent.parse_vm_stat("Pages occupied by compressor: 65536.\n")
        counters = {
            "hw.memsize": "17179869184", "hw.pagesize": "16384",
            "vm.page_pageable_internal_count": "327680", "vm.page_pageable_external_count": "196608",
            "vm.page_free_count": "262144", "vm.page_wired_count": "131072", "vm.page_purgeable_count": "32768",
            "kern.memorystatus_vm_pressure_level": "1",
        }
        mem = agent.unified_memory(vm, 17179869184, counters)
        self.assertEqual(mem["physical"], {"apps": 4608, "wired": 2048, "compressed": 1024, "cached": 3584, "free": 4096, "other": 1024})
        self.assertEqual(mem["used"], 8704)
        self.assertEqual(mem["memoryPressure"], "normal")
        self.assertEqual(mem["oomRisk"], "low")
        counters.pop("kern.memorystatus_vm_pressure_level")
        self.assertEqual(agent.unified_memory(vm, 17179869184, counters)["oomRisk"], None)

    def test_vm_stat_and_sysctl_match_the_ssh_collector_fixture_expectations(self):
        vm = agent.parse_vm_stat(fixture("vm_stat.txt"))
        memsize = int(agent.parse_sysctl(fixture("sysctl.txt"))["hw.memsize"])
        mem = agent.unified_memory(vm, memsize)
        self.assertEqual(vm["pageSize"], 16384)
        self.assertEqual(mem["total"], 262144)
        self.assertEqual(mem["gpuUsed"], 0)  # no driver figure: the pool stays unsplit
        self.assertEqual(mem["cpuUsed"], 195304)
        self.assertEqual(mem["used"], 195304)
        self.assertEqual(mem["available"], 66840)
        self.assertEqual(mem["percentage"], 75)
        self.assertIsNone(mem["oomRisk"])

    def test_an_unwired_idle_model_still_counts_as_used(self):
        vm = agent.parse_vm_stat(fixture("vm_stat-unwired.txt"))
        memsize = int(agent.parse_sysctl(fixture("sysctl.txt"))["hw.memsize"])
        mem = agent.unified_memory(vm, memsize)
        self.assertEqual(mem["gpuUsed"], 0)
        self.assertEqual(mem["used"], 197379)

    def test_gpu_share_is_the_driver_figure_not_wired_memory(self):
        vm = agent.parse_vm_stat(fixture("vm_stat.txt"))
        memsize = int(agent.parse_sysctl(fixture("sysctl.txt"))["hw.memsize"])
        ioreg = '"In use system memory"=104857600\n"In use system memory"=52428800\n'
        mem = agent.unified_memory(vm, memsize, None, agent.parse_gpu_in_use_bytes(ioreg))
        self.assertEqual(mem["gpuUsed"], 150)  # 100 + 50 MiB across accelerators
        self.assertEqual(mem["cpuUsed"], 195304 - 150)
        self.assertEqual(mem["used"], 195304)
        self.assertNotEqual(mem["gpuUsed"], round(vm["wired"] * vm["pageSize"] / agent.MB))

    def test_gpu_share_reading_edge_cases(self):
        self.assertIsNone(agent.parse_gpu_in_use_bytes(""))
        self.assertIsNone(agent.parse_gpu_in_use_bytes('"Device Utilization %"=3'))
        self.assertEqual(agent.gpu_share_mb(0, 1000), 0)  # a real zero stays a reading
        self.assertIsNone(agent.gpu_share_mb(None, 1000))
        self.assertIsNone(agent.gpu_share_mb(2000 * agent.MB, 1000))  # above the pool's use

    def test_boot_time_and_swap(self):
        sys = agent.parse_sysctl(fixture("sysctl.txt"))
        self.assertEqual(agent.parse_boot_time(sys["kern.boottime"]), 1790650919)
        self.assertEqual(agent.parse_swap_usage(sys["vm.swapusage"]),
                         {"total": 1024, "used": 78, "free": 946})

    def test_powermetrics_fixture(self):
        parsed = agent.parse_powermetrics(fixture("powermetrics-busy.txt"))
        self.assertEqual(parsed["gpuActivePct"], 100)
        self.assertEqual(parsed["gpuW"], 84.9)
        self.assertEqual(parsed["cpuW"], 5.1)
        self.assertEqual(parsed["combinedW"], 90)
        self.assertEqual(parsed["thermalPressure"], "Nominal")

    def test_netstat_link_row(self):
        self.assertEqual(agent.parse_netstat_bytes(fixture("netstat.txt")),
                         {"name": "en1", "rxBytes": 392966387598, "txBytes": 7952987339})

    def test_df_prefers_the_data_volume(self):
        original = agent.run
        agent.run = lambda cmd, timeout=1: fixture("df.txt")
        try:
            disks = agent.disk_stats()
        finally:
            agent.run = original
        self.assertEqual(len(disks), 1)
        self.assertEqual(disks[0]["label"], "/System/Volumes/Data")
        self.assertEqual(disks[0]["total"], 948534)

    def test_df_includes_external_volumes_and_skips_recovery_and_system_mounts(self):
        sample = "\n".join([
            "Filesystem         1024-blocks      Used  Available Capacity iused       ifree %iused  Mounted on",
            "/dev/disk3s1s1       482746452  13433800  309939412     5%  486811  3099394120    0%   /",
            "devfs                      205       205          0   100%     711           0  100%   /dev",
            "/dev/disk3s6         482746452   4194324  309939412     2%       4  3099394120    0%   /System/Volumes/VM",
            "/dev/disk3s5         482746452 143185356  309939412    32% 2073200  3099394120    0%   /System/Volumes/Data",
            "map auto_home                0         0          0   100%       0           0     -   /System/Volumes/Data/home",
            "/dev/disk3s3         482746452   1938708  309939412     1%      59  3099394120    0%   /Volumes/Recovery",
            "/dev/disk5s1        1953394756 150374752 1802727180     8%  861492 18027271800    0%   /Volumes/MacData",
            "/dev/disk6s1        1048576000 104857600  943718400    10%     100  9437184000    0%   /Volumes/My 2TB Drive",
        ])
        original = agent.run
        agent.run = lambda cmd, timeout=1: sample
        try:
            disks = agent.disk_stats()
        finally:
            agent.run = original
        self.assertEqual(
            [(d["device"], d["label"]) for d in disks],
            [
                ("disk3s5", "/System/Volumes/Data"),
                ("disk5s1", "/Volumes/MacData"),
                ("disk6s1", "/Volumes/My 2TB Drive"),
            ],
        )
        self.assertEqual(disks[1]["total"], 1907612)

    def test_parse_ioreg_disk_bytes_handles_property_order_and_driver_fallback(self):
        sample = "\n".join([
            "+-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x1>",
            '  |   "Statistics" = {"Bytes (Read)"=1000,"Bytes (Write)"=2000}',
            "  +-o External Media  <class IOMedia, id 0x2>",
            '    |   "BSD Name" = "disk6"',
            "+-o MacData@1  <class AppleAPFSVolume, id 0x3>",
            '  |   "Statistics" = {"Bytes read from block device"=3000,"Bytes written to block device"=4000}',
            '  |   "BSD Name" = "disk5s1"',
            "+-o Data@5  <class AppleAPFSVolume, id 0x4>",
            '  |   "BSD Name" = "disk3s5"',
            '  |   "Statistics" = {"Bytes read from block device"=5000,"Bytes written to block device"=6000}',
        ])
        parsed = agent.parse_ioreg_disk_bytes(sample)
        self.assertEqual(parsed["disk6"], (1000, 2000))
        self.assertEqual(parsed["disk5s1"], (3000, 4000))
        self.assertEqual(parsed["disk3s5"], (5000, 6000))

    def test_disk_stats_computes_per_disk_speeds_from_ioreg_deltas(self):
        df_text = "\n".join([
            "Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on",
            "/dev/disk3s5 482746452 143185356 309939412 32% 1 1 0% /System/Volumes/Data",
            "/dev/disk5s1 1953394756 150374752 1802727180 8% 1 1 0% /Volumes/MacData",
        ])
        ioreg_t1 = "\n".join([
            "+-o Data  <class AppleAPFSVolume, id 0x1>",
            '  |   "BSD Name" = "disk3s5"',
            '  |   "Statistics" = {"Bytes read from block device"=1000,"Bytes written to block device"=2000}',
            "+-o MacData  <class AppleAPFSVolume, id 0x2>",
            '  |   "Statistics" = {"Bytes read from block device"=10000,"Bytes written to block device"=20000}',
            '  |   "BSD Name" = "disk5s1"',
        ])
        ioreg_t2 = "\n".join([
            "+-o Data  <class AppleAPFSVolume, id 0x1>",
            '  |   "BSD Name" = "disk3s5"',
            '  |   "Statistics" = {"Bytes read from block device"=5000,"Bytes written to block device"=10000}',
            "+-o MacData  <class AppleAPFSVolume, id 0x2>",
            '  |   "Statistics" = {"Bytes read from block device"=30000,"Bytes written to block device"=60000}',
            '  |   "BSD Name" = "disk5s1"',
        ])
        original_run = agent.run
        original_mono = agent.time.monotonic
        original_last = agent._LAST_DISK_IO
        state = {"ioreg": ioreg_t1, "t": 100.0}
        agent.run = lambda cmd, timeout=1: df_text if cmd[0] == "df" else state["ioreg"]
        agent.time.monotonic = lambda: state["t"]
        agent._LAST_DISK_IO = None
        try:
            first = agent.disk_stats()
            self.assertEqual(first[0]["readSpeed"], 0)
            state["ioreg"] = ioreg_t2
            state["t"] = 102.0
            second = agent.disk_stats()
        finally:
            agent.run = original_run
            agent.time.monotonic = original_mono
            agent._LAST_DISK_IO = original_last
        self.assertEqual(second[0]["readSpeed"], 2000)
        self.assertEqual(second[0]["writeSpeed"], 4000)
        self.assertEqual(second[1]["readSpeed"], 10000)
        self.assertEqual(second[1]["writeSpeed"], 20000)

    def test_parse_ioreg_disk_bytes_scopes_stats_to_nodes_in_nested_apfs_trees(self):
        # Real `ioreg -r -c IOBlockStorageDriver -k Statistics -l` shape (Mac mini,
        # trimmed to two trees): driver -> whole-disk IOMedia -> partition scheme ->
        # APFS container scheme/media/container -> synthetic media -> volumes.
        parsed = agent.parse_ioreg_disk_bytes(fixture("ioreg.txt"))
        # Whole-disk IOMedia directly under each IOBlockStorageDriver inherits the
        # driver's raw counters (Samsung 970 EVO Plus 2TB, then the internal APPLE SSD).
        self.assertEqual(parsed["disk4"], (626916917248, 423416738304))
        self.assertEqual(parsed["disk0"], (4387984588800, 1780303220736))
        # APFS volumes report their own Statistics wherever the properties sit.
        self.assertEqual(parsed["disk5s1"], (623817478144, 417254617088))
        self.assertEqual(parsed["disk1s1"], (2146304, 20480))
        # Plain partitions (EFI/MSR/data) and synthetic container media have no
        # Statistics of their own and must not inherit any.
        for absent in ("disk4s1", "disk4s2", "disk4s3", "disk5", "disk1"):
            self.assertNotIn(absent, parsed)
        # The AppleAPFSContainerScheme counters (626770640896 read) belong to a node
        # without a BSD Name and must not land on any device.
        self.assertNotIn(626770640896, [read for read, _write in parsed.values()])

    def test_disk_stats_maps_sealed_root_snapshot_to_its_base_volume_io(self):
        df_text = "\n".join([
            "Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on",
            "/dev/disk3s1s1 482746452 13433800 309939412 5% 1 1 0% /",
        ])
        ioreg_t1 = "\n".join([
            "+-o System  <class AppleAPFSVolume, id 0x1>",
            '  |   "BSD Name" = "disk3s1"',
            '  |   "Statistics" = {"Bytes read from block device"=1000,"Bytes written to block device"=2000}',
        ])
        ioreg_t2 = "\n".join([
            "+-o System  <class AppleAPFSVolume, id 0x1>",
            '  |   "BSD Name" = "disk3s1"',
            '  |   "Statistics" = {"Bytes read from block device"=4001,"Bytes written to block device"=5001}',
        ])
        original_run = agent.run
        original_mono = agent.time.monotonic
        original_last = agent._LAST_DISK_IO
        state = {"ioreg": ioreg_t1, "t": 10.0}
        agent.run = lambda cmd, timeout=1: df_text if cmd[0] == "df" else state["ioreg"]
        agent.time.monotonic = lambda: state["t"]
        agent._LAST_DISK_IO = None
        try:
            agent.disk_stats()
            state["ioreg"] = ioreg_t2
            state["t"] = 11.0
            second = agent.disk_stats()
        finally:
            agent.run = original_run
            agent.time.monotonic = original_mono
            agent._LAST_DISK_IO = original_last
        self.assertEqual(len(second), 1)
        self.assertEqual(second[0]["device"], "disk3s1s1")
        self.assertEqual(second[0]["readSpeed"], 3001)
        self.assertEqual(second[0]["writeSpeed"], 3001)

    def test_iostat_reads_the_second_sample(self):
        text = (
            "              disk0               cpu    load average\n"
            "KB/t  tps MB/s  us sy id   1m   5m  15m\n"
            "19.71 776 14.9  18 27 55  61.44 64.76 69.57\n"
            " 9.62 555  5.2  45 55  0  61.44 64.76\n"
        )
        original = agent.run
        agent.run = lambda cmd, timeout=1: text
        try:
            sample = agent.cpu_sample_iostat()
        finally:
            agent.run = original
        self.assertEqual(sample["usagePercent"], 100.0)
        self.assertEqual(sample["source"], "iostat")
        self.assertIsNone(sample["perCorePercent"])

    def test_iostat_without_a_us_sy_id_header_is_no_sample(self):
        original = agent.run
        agent.run = lambda cmd, timeout=1: "iostat: unsupported\n"
        try:
            self.assertIsNone(agent.cpu_sample_iostat())
        finally:
            agent.run = original


class AvailabilityTests(unittest.TestCase):
    """Anything macOS only hands to root is declared unavailable, never zeroed."""

    def test_gpu_signals_without_root_are_declared_unavailable(self):
        block, unavailable = agent.gpu_stats(allow_powermetrics=False)
        self.assertEqual(block["powermetrics"], "requires-root")
        self.assertIsNone(block["activePercent"])
        self.assertIsNone(block["anePowerW"])
        self.assertEqual(
            {row["metric"] for row in unavailable},
            {"gpu.utilization", "gpu.power", "ane.power", "cpu.power"},
        )
        self.assertTrue(all("root" in row["reason"] for row in unavailable))

    def test_powermetrics_that_returns_nothing_is_still_unavailable(self):
        original = agent.run
        agent.run = lambda cmd, timeout=1: ""
        try:
            block, unavailable = agent.gpu_stats(allow_powermetrics=True)
        finally:
            agent.run = original
        self.assertEqual(block["powermetrics"], "failed")
        self.assertEqual(len(unavailable), 4)

    def test_network_without_a_default_route_is_declared_unavailable(self):
        original = agent.default_interface
        agent.default_interface = lambda: None
        try:
            network, notes = agent.network_stats()
        finally:
            agent.default_interface = original
        self.assertIsNone(network)
        self.assertEqual(notes, ["no default route"])

    def test_snapshot_reports_what_it_could_not_read(self):
        inventory = {"defaults": {}, "runtimes": []}
        outputs = {
            "sysctl": fixture("sysctl.txt"),
            "vm_stat": fixture("vm_stat.txt"),
            "df": fixture("df.txt"),
            "route": "   interface: en0\n",
            "netstat": fixture("netstat.txt"),
            "ipconfig": "10.0.0.5\n",
        }
        original_run = agent.run
        original_sockets = agent.listening_sockets
        original_probe = agent.probe_reachability
        agent.run = lambda cmd, timeout=1: outputs.get(cmd[0], "")
        agent.listening_sockets = lambda: {}
        agent.probe_reachability = lambda *a: [{"target": "1.1.1.1:53", "ok": True, "rttMs": 9}]
        try:
            snap = agent.collect_snapshot(inventory, allow_powermetrics=False,
                                         cpu_probe=None, procs={}, listeners={})
        finally:
            agent.run = original_run
            agent.listening_sockets = original_sockets
            agent.probe_reachability = original_probe

        self.assertEqual(snap["schema"], agent.SCHEMA)
        self.assertEqual(snap["bootTime"], 1790650919)
        self.assertGreater(snap["uptimeSeconds"], 0)
        self.assertEqual(snap["runtimes"], [])
        self.assertEqual(snap["memory"]["total"], 262144)
        self.assertEqual(snap["disks"][0]["label"], "/System/Volumes/Data")
        self.assertEqual(snap["network"]["interfaces"][0]["ip"], "10.0.0.5")
        self.assertEqual(snap["network"]["reachability"][0]["ok"], True)
        metrics = {row["metric"] for row in snap["unavailable"]}
        self.assertEqual(snap["cpu"]["usagePercent"], None)
        self.assertIn("cpu.usage", metrics)
        self.assertIn("cpu.perCore", metrics)
        self.assertIn("gpu.power", metrics)
        for component in ("cpu", "gpu"):
            self.assertIsNone(snap[component]["temperature"])
            self.assertIn({"metric": f"{component}.temperature", "reason": "requires root for powermetrics"}, snap["unavailable"])
        self.assertEqual(snap["thermal"]["pressureState"], "unknown")


class TemperatureTests(unittest.TestCase):
    def test_parser_reads_the_powermetrics_fixture(self):
        text = (HERE / "tests" / "fixtures" / "powermetrics-die-temperature.txt").read_text("utf-8")
        parsed = agent.parse_powermetrics_temperatures(text)
        self.assertEqual(parsed["cpuCelsius"], 46.23)
        self.assertEqual(parsed["gpuCelsius"], 42.11)
        self.assertEqual(parsed["unit"], "celsius")

    def test_parser_ignores_a_suffix_and_rejects_missing_or_absurd_lines(self):
        parsed = agent.parse_powermetrics_temperatures(
            "CPU die temperature: 51.50 C (simulated:1)\nGPU die temperature: 400.00 C\n"
        )
        self.assertEqual(parsed["cpuCelsius"], 51.5)
        self.assertIsNone(parsed["gpuCelsius"])
        self.assertEqual(agent.parse_powermetrics_temperatures("")["unit"], None)
        self.assertIsNone(agent.parse_powermetrics_temperatures("unrecognized sampler: smc\n")["cpuCelsius"])

    def test_ordinary_user_stays_unavailable_even_if_smc_text_is_supplied(self):
        called = []
        original = agent.read_smc_temperature_text
        agent.read_smc_temperature_text = lambda timeout=1.5: called.append(1) or "CPU die temperature: 1.00 C"
        original_run = agent.run
        agent.run = lambda cmd, timeout=1: "Note: No thermal warning level has been recorded\n" if cmd[0] == "pmset" else ""
        try:
            snap = agent.collect_snapshot(
                {"defaults": {}, "runtimes": []},
                allow_powermetrics=False,
                cpu_probe=None,
                procs={},
                listeners={},
                elevated=False,
                smc_temperature_text=(HERE / "tests" / "fixtures" / "powermetrics-die-temperature.txt").read_text("utf-8"),
            )
        finally:
            agent.read_smc_temperature_text = original
            agent.run = original_run
        self.assertEqual(called, [])
        self.assertIsNone(snap["cpu"]["temperature"])
        self.assertIsNone(snap["gpu"]["temperature"])
        self.assertIsNone(snap["cpu"]["temperatureUnit"])
        for component in ("cpu", "gpu"):
            self.assertIn(
                {"metric": f"{component}.temperature", "reason": "requires root for powermetrics"},
                snap["unavailable"],
            )
        self.assertEqual(snap["thermal"]["pressureState"], "nominal")

    def test_elevated_collector_publishes_parsed_temperatures_with_units(self):
        die = (HERE / "tests" / "fixtures" / "powermetrics-die-temperature.txt").read_text("utf-8")
        calls = []

        def fake_run(cmd, timeout=1):
            calls.append(cmd)
            if "powermetrics" in cmd:
                return die
            if cmd and cmd[0] == "pmset":
                return "Note: No thermal warning level has been recorded\n"
            return ""

        original_run = agent.run
        original_smc = agent.read_smc_temperature_text
        agent.run = fake_run
        agent.read_smc_temperature_text = lambda timeout=1.5: (_ for _ in ()).throw(AssertionError("SMC should not run"))
        try:
            snap = agent.collect_snapshot(
                {"defaults": {}, "runtimes": []},
                allow_powermetrics=True,
                cpu_probe=None,
                procs={},
                listeners={},
                elevated=True,
                smc_temperature_text="",
            )
        finally:
            agent.run = original_run
            agent.read_smc_temperature_text = original_smc
        self.assertEqual(snap["cpu"]["temperature"], 46.23)
        self.assertEqual(snap["gpu"]["temperature"], 42.11)
        self.assertEqual(snap["cpu"]["temperatureUnit"], "celsius")
        self.assertEqual(snap["gpu"]["temperatureUnit"], "celsius")
        self.assertEqual(snap["cpu"]["temperatureSource"], "powermetrics")
        self.assertEqual(snap["gpu"]["temperatureSource"], "powermetrics")
        self.assertEqual(snap["thermal"]["pressureState"], "nominal")
        metrics = {row["metric"] for row in snap["unavailable"]}
        self.assertNotIn("cpu.temperature", metrics)
        self.assertNotIn("gpu.temperature", metrics)
        self.assertNotIn("_powermetricsText", snap["gpu"])
        self.assertEqual(sum(1 for cmd in calls if "powermetrics" in cmd), 1)

    def test_elevated_collector_uses_smc_text_when_powermetrics_has_no_die_line(self):
        die = (HERE / "tests" / "fixtures" / "powermetrics-die-temperature.txt").read_text("utf-8")
        original_run = agent.run
        agent.run = lambda cmd, timeout=1: "CPU Power: 1000 mW\nGPU Power: 2000 mW\nCombined Power (CPU + GPU + ANE): 3000 mW\n" if "powermetrics" in cmd else ""
        try:
            snap = agent.collect_snapshot(
                {"defaults": {}, "runtimes": []},
                allow_powermetrics=True,
                cpu_probe=None,
                procs={},
                listeners={},
                elevated=True,
                smc_temperature_text=die,
            )
        finally:
            agent.run = original_run
        self.assertEqual(snap["cpu"]["temperatureSource"], "smc")
        self.assertEqual(snap["gpu"]["temperatureSource"], "smc")
        self.assertEqual(snap["cpu"]["temperature"], 46.23)
        self.assertEqual(snap["gpu"]["temperature"], 42.11)


class CommandTimeoutTests(unittest.TestCase):
    def test_run_returns_when_the_command_does_not_exit(self):
        started = time.monotonic()
        text = agent.run(["sleep", "30"], timeout=0.3)
        elapsed = time.monotonic() - started
        self.assertEqual(text, "")
        self.assertLess(elapsed, 3.0, f"run waited {elapsed:.2f}s for a command that ignores the clock")

    def test_metrics_does_not_wait_on_an_in_flight_collection(self):
        started = threading.Event()
        release = threading.Event()

        def blocked(inventory, **kwargs):
            started.set()
            release.wait(5)
            return {"schema": agent.SCHEMA, "ok": True}

        original = agent.collect_snapshot
        agent.collect_snapshot = blocked
        httpd = None
        try:
            cache = agent.SampleCache({"runtimes": []}, allow_powermetrics=False, ttl=0)
            httpd = agent.ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(cache))
            port = httpd.server_address[1]
            server = threading.Thread(target=httpd.serve_forever, daemon=True)
            server.start()

            def first():
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=5) as resp:
                    resp.read()

            worker = threading.Thread(target=first)
            worker.start()
            self.assertTrue(started.wait(2), "collector never started")
            began = time.monotonic()
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=2)
            self.assertEqual(ctx.exception.code, 503)
            body = json.loads(ctx.exception.read())
            ctx.exception.close()
            self.assertLess(time.monotonic() - began, 1.0)
            self.assertEqual(body["status"], "pending")
            self.assertNotIn("schema", body)
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
                self.assertTrue(json.loads(resp.read())["ok"])
        finally:
            release.set()
            if "worker" in locals():
                worker.join(2)
            if httpd is not None:
                httpd.shutdown()
                httpd.server_close()
            agent.collect_snapshot = original

    def test_late_sample_is_published_and_only_one_worker_owns_refresh(self):
        release = threading.Event()
        entered = threading.Event()
        calls = []

        def collect(inventory, **kwargs):
            calls.append(1)
            entered.set()
            release.wait(2)
            return {"schema": agent.SCHEMA, "cpu": {"temperature": 46}, "unavailable": []}

        with patch.object(agent, "collect_snapshot", side_effect=collect), patch.object(agent, "COLLECT_DEADLINE_S", 0.02):
            cache = agent.SampleCache({}, False, ttl=60)
            try:
                self.assertEqual(cache.get()["status"], "pending")
                self.assertTrue(entered.is_set())
                worker = cache._worker
                for _ in range(4):
                    self.assertEqual(cache.get(force=True)["status"], "pending")
                self.assertEqual(len(calls), 1)
                release.set()
                worker.join(2)
                self.assertEqual(cache.get()["cpu"]["temperature"], 46)
                self.assertFalse(cache.get()["sampleStale"])
                self.assertEqual(len(calls), 1)

                release.clear()
                entered.clear()
                with patch.object(agent.time, "monotonic", return_value=cache._at + 61):
                    response = cache.get()
                    self.assertTrue(response["sampleStale"])
                    self.assertAlmostEqual(response["sampleAgeSeconds"], 61)
                    self.assertEqual(response["cpu"]["temperature"], 46)
                    self.assertEqual(response["unavailable"][0]["metric"], "agent.sample")
                    worker = cache._worker
                    cache.get(force=True)
                    self.assertEqual(len(calls), 2)
                release.set()
                worker.join(2)
                self.assertFalse(cache.get()["sampleStale"])
            finally:
                release.set()
                if cache._worker:
                    cache._worker.join(2)

    def test_failed_collection_releases_ownership_for_next_sample(self):
        with patch.object(agent, "collect_snapshot", side_effect=[RuntimeError("probe failed"), {"schema": agent.SCHEMA, "cpu": {"temperature": 47}}]):
            cache = agent.SampleCache({}, False, ttl=60)
            self.assertEqual(cache.get()["status"], "pending")
            self.assertEqual(cache.get()["cpu"]["temperature"], 47)

    def test_smc_wait_timeout_does_not_start_a_second_reader(self):
        releases = [threading.Event(), threading.Event()]
        results = ["CPU die temperature: 46 C\nGPU die temperature: 42 C", "CPU die temperature: 51 C\nGPU die temperature: 48 C"]
        calls = []

        def read():
            index = len(calls)
            calls.append(1)
            releases[index].wait(2)
            return results[index]

        with patch.object(agent, "_smc_temperature_text_from_reader", side_effect=read):
            try:
                self.assertEqual(agent.read_smc_temperature_text(0.01), "")
                worker = agent._SMC_READ[0]
                for _ in range(4):
                    self.assertEqual(agent.read_smc_temperature_text(0.01), "")
                self.assertEqual(len(calls), 1)
                releases[0].set()
                worker.join(2)
                self.assertFalse(worker.is_alive())
                temps = agent.resolve_die_temperatures("", elevated=True)
                self.assertEqual(temps["cpuCelsius"], 46)
                self.assertEqual(temps["gpuCelsius"], 42)
                self.assertEqual(len(calls), 1)
                self.assertEqual(agent.read_smc_temperature_text(0.01), "")
                self.assertEqual(len(calls), 2)
                worker = agent._SMC_READ[0]
                releases[1].set()
                worker.join(2)
                self.assertFalse(worker.is_alive())
                self.assertEqual(agent.read_smc_temperature_text(0.01), results[1])
                self.assertEqual(len(calls), 2)
            finally:
                for release in releases:
                    release.set()
                if agent._SMC_READ:
                    agent._SMC_READ[0].join(2)


class PrivilegedInstallationTests(unittest.TestCase):
    def test_plist_round_trip_escapes_paths_and_uses_isolated_protected_copy(self):
        dest = Path('/Library/Application Support/R&D "collector"')
        data = plistlib.loads(installer.build_plist(HERE / "ai.onyx.sparkdash-mac-agent.privileged.plist", dest))
        args = data["ProgramArguments"]
        self.assertEqual(args[:3], ["/usr/bin/python3", "-I", str(dest / "sparkdash_mac_agent.py")])
        self.assertEqual(args[args.index("--config") + 1], str(dest / "runtimes.json"))
        self.assertEqual(args[args.index("--host") + 1], "127.0.0.1")

    def test_all_installation_parents_must_be_root_owned_protected_directories(self):
        path = Path("/Library/Application Support/collector")
        safe = SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755)
        with patch.object(Path, "lstat", return_value=safe):
            installer.protected_directory(path)
        for parent in (path, *path.parents):
            for uid, mode in ((501, stat.S_IFDIR | 0o755), (0, stat.S_IFDIR | 0o775), (0, stat.S_IFLNK | 0o755)):
                def info(value):
                    return SimpleNamespace(st_uid=uid, st_mode=mode) if value == parent else safe
                with patch.object(Path, "lstat", autospec=True, side_effect=info), self.assertRaises(PermissionError):
                    installer.protected_directory(path)

    def test_install_copies_only_payload_and_atomically_replaces_symlinks(self):
        with tempfile.TemporaryDirectory(dir=HERE / "tests") as directory:
            root = Path(directory)
            source = root / "R&D checkout"
            source.mkdir()
            for name, contents in (("sparkdash_mac_agent.py", b"print('collector')"), ("runtimes.json", b'{"runtimes": []}'), ("unrelated.py", b"extra")):
                (source / name).write_bytes(contents)
            dest = root / "installed"
            dest.mkdir()
            victim = root / "user-file"
            victim.write_bytes(b"untouched")
            (dest / "sparkdash_mac_agent.py").symlink_to(victim)
            plist = root / "candidate.plist"
            plist.write_bytes(installer.build_plist(HERE / "ai.onyx.sparkdash-mac-agent.privileged.plist", dest))
            output = root / "daemon.plist"
            with patch.object(installer, "protected_directory"), patch.object(installer.os, "chown"), patch.object(installer.os, "fchown") as owner:
                installer.install_payload(source, dest, plist, output)
            self.assertEqual(set(p.name for p in dest.iterdir()), {"sparkdash_mac_agent.py", "runtimes.json"})
            for name in ("sparkdash_mac_agent.py", "runtimes.json"):
                self.assertEqual((dest / name).read_bytes(), (source / name).read_bytes())
                self.assertEqual(stat.S_IMODE((dest / name).stat().st_mode), 0o644)
                self.assertFalse((dest / name).is_symlink())
            self.assertEqual(victim.read_bytes(), b"untouched")
            self.assertEqual(plistlib.loads(output.read_bytes()), plistlib.loads(plist.read_bytes()))
            self.assertEqual(owner.call_count, 3)
            self.assertTrue(all(call.args[1:] == (0, 0) for call in owner.call_args_list))
            with patch.object(installer, "protected_directory", side_effect=PermissionError("unprotected")):
                with self.assertRaises(PermissionError):
                    installer.install_payload(source, dest, plist, output)
            self.assertEqual(victim.read_bytes(), b"untouched")

    def test_build_plist_adds_storage_categories_flag_when_requested(self):
        dest = Path("/Library/Application Support/sparkdash-collector")
        without = plistlib.loads(installer.build_plist(HERE / "ai.onyx.sparkdash-mac-agent.privileged.plist", dest))
        self.assertNotIn("--storage-categories", without["ProgramArguments"])
        self.assertEqual(without["ProgramArguments"][0], "/usr/bin/python3")
        with_flag = plistlib.loads(
            installer.build_plist(
                HERE / "ai.onyx.sparkdash-mac-agent.privileged.plist",
                dest,
                storage_categories=True,
                use_app_bundle=False,
            )
        )
        self.assertIn("--storage-categories", with_flag["ProgramArguments"])
        # Without the launcher there is no interpreter fallback to hand Full Disk Access to.
        self.assertEqual(with_flag["ProgramArguments"][:2], ["/usr/bin/python3", "-I"])

    def test_build_plist_uses_branded_app_bundle_for_storage_categories_when_enabled(self):
        dest = Path("/Library/Application Support/sparkdash-collector")
        bundle_plist = plistlib.loads(
            installer.build_plist(
                HERE / "ai.onyx.sparkdash-mac-agent.privileged.plist",
                dest,
                storage_categories=True,
                use_app_bundle=True,
            )
        )
        self.assertEqual(
            bundle_plist["ProgramArguments"][0],
            str(dest / "SparkDash Mac Agent.app" / "Contents" / "MacOS" / "SparkDash Mac Agent"),
        )
        self.assertIn("--storage-categories", bundle_plist["ProgramArguments"])
        # The launcher pins the agent script; the plist must not pass one.
        self.assertNotIn(str(dest / "sparkdash_mac_agent.py"), bundle_plist["ProgramArguments"])
        self.assertEqual(bundle_plist["ProgramArguments"][1], "--serve")

    def test_launcher_source_pins_root_isolated_installed_agent(self):
        dest = Path('/Library/Application Support/odd "dir"\\x')
        source = installer.launcher_source(dest)
        self.assertNotIn("@AGENT_SCRIPT@", source)
        self.assertIn('AGENT_SCRIPT[] = "/Library/Application Support/odd \\"dir\\"\\\\x/sparkdash_mac_agent.py";', source)
        self.assertIn("geteuid() != 0", source)
        self.assertIn('child_argv[1] = (char *)"-I";', source)
        self.assertNotEqual(installer._launcher_hash(b"", source),
                            installer._launcher_hash(b"", installer.launcher_source(Path("/other"))))
        with self.assertRaises(ValueError):
            installer.launcher_source(Path("/bad\npath"))

    def test_ensure_app_bundle_compiles_signs_icons_executes_and_is_idempotent(self):
        if not installer.can_build_app_bundle():
            self.skipTest("macOS clang/codesign toolchain unavailable")
        with tempfile.TemporaryDirectory(dir=HERE / "tests") as directory:
            root = Path(directory)
            install_dir = root / "install"
            install_dir.mkdir()
            icon_png = HERE.parent.parent / "public" / "icons" / "icon-512.png"
            with patch.object(installer.os, "chown"):
                app_path = installer.ensure_app_bundle(HERE, install_dir, icon_path=icon_png)
                exe_path = app_path / "Contents" / "MacOS" / installer.APP_EXECUTABLE_NAME
                info = plistlib.loads((app_path / "Contents" / "Info.plist").read_bytes())
                self.assertEqual(info["CFBundleIdentifier"], "ai.onyx.sparkdash-mac-agent")
                self.assertEqual(info["CFBundleName"], "SparkDash Mac Agent")
                self.assertEqual(info["CFBundleExecutable"], "SparkDash Mac Agent")
                if icon_png.is_file() and Path("/usr/bin/iconutil").is_file():
                    self.assertEqual(info.get("CFBundleIconFile"), "AppIcon")
                    self.assertTrue((app_path / "Contents" / "Resources" / "AppIcon.icns").is_file())
                verify = subprocess.run(
                    ["/usr/bin/codesign", "--verify", "--strict", str(app_path)],
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(verify.returncode, 0, verify.stderr)
                self.assertTrue(installer.has_hardened_runtime(app_path))

                stat_before = exe_path.stat()
                app_again = installer.ensure_app_bundle(HERE, install_dir, icon_path=icon_png)
                self.assertEqual(app_again, app_path)
                stat_after = exe_path.stat()
                self.assertEqual(stat_before.st_ino, stat_after.st_ino)
                self.assertEqual(stat_before.st_mtime_ns, stat_after.st_mtime_ns)

                # A non-root caller must never reach Python under the FDA identity.
                if os.geteuid() != 0:
                    run_res = subprocess.run(
                        [str(exe_path), "-c", 'print("ran")'],
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=False,
                    )
                    self.assertEqual(run_res.returncode, 126)
                    self.assertNotIn("ran", run_res.stdout)
                    self.assertIn("refusing to run without root", run_res.stderr)

    def test_install_preserves_existing_root_owned_storage_categories_config(self):
        with tempfile.TemporaryDirectory(dir=HERE / "tests") as directory:
            root = Path(directory)
            source = root / "src"
            source.mkdir()
            (source / "sparkdash_mac_agent.py").write_bytes(b"print('agent')\n")
            (source / "runtimes.json").write_text(json.dumps({"runtimes": [{"name": "a"}]}), "utf-8")
            dest = root / "installed"
            dest.mkdir()
            existing_cfg = {"runtimes": [], "storageCategories": {"enabled": True, "home": "/Users/alice"}}
            (dest / "runtimes.json").write_text(json.dumps(existing_cfg), "utf-8")
            plist = root / "candidate.plist"
            plist.write_bytes(installer.build_plist(HERE / "ai.onyx.sparkdash-mac-agent.privileged.plist", dest))
            output = root / "daemon.plist"
            root_reg = SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0)
            with patch.object(installer, "protected_directory"), \
                 patch.object(installer.os, "chown"), \
                 patch.object(installer.os, "fchown"), \
                 patch.object(Path, "lstat", return_value=root_reg):
                installer.install_payload(source, dest, plist, output)
            installed_cfg = json.loads((dest / "runtimes.json").read_text("utf-8"))
            self.assertEqual(installed_cfg["runtimes"], [{"name": "a"}])
            self.assertEqual(installed_cfg["storageCategories"], {"enabled": True, "home": "/Users/alice"})


class ThermalTests(unittest.TestCase):
    def test_last_recorded_states(self):
        for state in ("nominal", "slow", "trapped"):
            with self.subTest(state=state):
                text = fixture(f"pmset-therm-{state}.txt")
                parsed = agent.parse_pmset_therm(text)
                self.assertEqual(parsed["pressureState"], state)
                self.assertEqual(parsed["lastRecordedEvents"], text.splitlines())

    def test_unknown_and_no_event_output(self):
        for text in ("", "Error: Failed to get thermal warning level", "Thermal Warning Level = 255", "Thermal Warning Level = 42"):
            self.assertEqual(agent.parse_pmset_therm(text)["pressureState"], "unknown")
        self.assertEqual(agent.parse_pmset_therm("Note: No thermal warning level has been recorded")["pressureState"], "nominal")


class ServeTests(unittest.TestCase):
    def test_metrics_and_health_endpoints(self):
        inventory = {"defaults": {}, "runtimes": []}
        cache = agent.SampleCache(inventory, allow_powermetrics=False, ttl=0)
        cache.get = lambda force=False: {"schema": agent.SCHEMA, "ok": True}
        httpd = agent.ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(cache))
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=2) as resp:
                self.assertEqual(json.loads(resp.read())["ok"], True)
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
                self.assertEqual(json.loads(resp.read())["schema"], agent.SCHEMA)
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/nope", timeout=2)
            self.assertEqual(ctx.exception.code, 404)
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_cache_serves_one_sample_inside_its_ttl(self):
        calls = []
        original = agent.collect_snapshot
        agent.collect_snapshot = lambda inventory, **kw: (calls.append(1), {"n": len(calls)})[1]
        try:
            cache = agent.SampleCache({"runtimes": []}, allow_powermetrics=False, ttl=60)
            self.assertEqual(cache.get()["n"], 1)
            self.assertEqual(cache.get()["n"], 1)
            self.assertEqual(cache.get(force=True)["n"], 2)
        finally:
            agent.collect_snapshot = original




class NetworkProbeTests(unittest.TestCase):
    def test_probe_serves_counters_for_its_interface_only(self):
        probe = agent.NetworkProbe()
        with patch.object(agent, "default_interface", return_value="en1"), \
             patch.object(agent, "run", lambda cmd, timeout=1: netstat_text(10, 20)):
            probe._refresh()
        self.assertEqual(probe.counters_for("en1"), {"name": "en1", "rxBytes": 10, "txBytes": 20})
        self.assertIsNone(probe.counters_for("en0"))
        self.assertIsNone(probe.counters_for(None))

    def test_probe_counters_expire_past_the_max_age(self):
        probe = agent.NetworkProbe()
        with patch.object(agent, "default_interface", return_value="en1"), \
             patch.object(agent, "run", lambda cmd, timeout=1: netstat_text(10, 20)):
            probe._refresh()
        self.assertIsNotNone(probe.counters_for("en1"))
        future = probe._at + agent.NETWORK_COUNTER_MAX_AGE_S + 0.5
        with patch.object(agent.time, "monotonic", return_value=future):
            self.assertIsNone(probe.counters_for("en1"), "a dead probe must not pin old counters forever")

    def test_network_stats_reads_the_probe_and_falls_back_inline(self):
        probe = agent.NetworkProbe()
        with patch.object(agent, "default_interface", return_value="en1"), \
             patch.object(agent, "run", lambda cmd, timeout=1: netstat_text(10, 20)):
            probe._refresh()

        def no_inline_netstat(cmd, timeout=1):
            if cmd[0] == "netstat":
                raise AssertionError("fresh probe counters must not trigger an inline netstat")
            return "192.168.9.6\n"

        with patch.object(agent, "default_interface", return_value="en1"), \
             patch.object(agent, "run", no_inline_netstat):
            network, notes = agent.network_stats(probe)
        self.assertEqual(network["interfaces"][0]["rxBytes"], 10)
        self.assertEqual(network["interfaces"][0]["ip"], "192.168.9.6")
        self.assertEqual(notes, [])

        cold = agent.NetworkProbe()  # never refreshed: the one-shot inline read still works
        def netstat_only(cmd, timeout=1):
            return netstat_text(30, 40) if cmd[0] == "netstat" else "192.168.9.7\n"

        with patch.object(agent, "default_interface", return_value="en1"), \
             patch.object(agent, "run", netstat_only):
            network, notes = agent.network_stats(cold)
        self.assertEqual(network["interfaces"][0]["rxBytes"], 30)

    def test_served_sample_stamps_moving_network_counters_even_when_serve_stale(self):
        """The regression behind Network 0 B/s: a server polling faster than the
        build must never diff the same byte counters twice, on either serve path."""
        release = threading.Event()

        def collect(inventory, **kwargs):
            release.wait(2)
            return {
                "schema": agent.SCHEMA,
                "network": {"primaryInterface": "en1",
                            "interfaces": [{"name": "en1", "rxBytes": 100, "txBytes": 7,
                                            "ip": "192.168.9.6", "operstate": "up"}]},
                "unavailable": [],
            }

        probe = agent.NetworkProbe()

        def drive(rx):
            text = netstat_text(rx, rx + 5)
            with patch.object(agent, "default_interface", return_value="en1"), \
                 patch.object(agent, "run", lambda cmd, timeout=1: text):
                probe._refresh()

        drive(500)
        with patch.object(agent, "collect_snapshot", side_effect=collect), \
             patch.object(agent, "COLLECT_DEADLINE_S", 0.02):
            cache = agent.SampleCache({}, False, network_probe=probe, ttl=60)
            try:
                self.assertEqual(cache.get()["status"], "pending")
                release.set()
                cache._worker.join(2)
                served = cache.get()
                self.assertEqual(served["network"]["interfaces"][0]["rxBytes"], 500,
                                 "a fresh serve must carry the probe's counters, not the build's frozen ones")

                drive(900)
                served = cache.get()
                self.assertEqual(served["network"]["interfaces"][0]["rxBytes"], 900)

                release.clear()  # block the next build so the old sample is served stale
                stale_now = cache._at + 61
                with patch.object(agent.time, "monotonic", return_value=stale_now):
                    self.assertTrue(cache.get()["sampleStale"])
                    drive(1200)  # the probe keeps sampling on its own clock inside the stale window
                    served = cache.get(force=True)  # worker in flight → serve-stale path
                self.assertTrue(served["sampleStale"])
                self.assertEqual(served["network"]["interfaces"][0]["rxBytes"], 1200,
                                 "even a stale sample must carry advancing counters")

                self.assertEqual(cache._sample["network"]["interfaces"][0]["rxBytes"], 100,
                                 "the cached sample itself must stay untouched")
            finally:
                release.set()
                if cache._worker:
                    cache._worker.join(2)


class ReviewRegressionTests(unittest.TestCase):
    def test_background_cpu_failure_expires_previous_sample_and_recovers(self):
        probe = agent.CpuProbe()
        with patch.object(agent, "cpu_sample_psutil", return_value={"usagePercent": 91}), patch.object(agent, "cpu_sample_iostat", return_value=None), patch.object(agent, "cpu_sample_top", return_value=None):
            probe._refresh()
            self.assertEqual(probe.sample()["usagePercent"], 91)
        with patch.object(agent, "cpu_sample_psutil", return_value=None), patch.object(agent, "cpu_sample_iostat", return_value=None), patch.object(agent, "cpu_sample_top", return_value=None):
            probe._refresh()
            self.assertIsNone(probe.sample())
        with patch.object(agent, "cpu_sample_psutil", return_value={"usagePercent": 32}):
            probe._refresh()
            self.assertEqual(probe.sample()["usagePercent"], 32)

    def test_parsed_cpu_power_is_published_and_missing_power_is_unknown(self):
        with patch.object(agent, "run", return_value="CPU Power: 10000 mW\nGPU Power: 2000 mW\nCombined Power (CPU + GPU + ANE): 12000 mW\n"):
            block, gaps = agent.gpu_stats(True)
        self.assertEqual(block["cpuW"], 10)
        self.assertNotIn("cpu.power", {gap["metric"] for gap in gaps})
        block, gaps = agent.gpu_stats(False)
        self.assertIsNone(block["cpuW"])
        self.assertIn("cpu.power", {gap["metric"] for gap in gaps})

    def test_failed_process_probe_is_unknown_instead_of_empty(self):
        with patch.object(agent, "run", return_value=""):
            with self.assertRaises(RuntimeError):
                agent.list_processes()
        failed = SimpleNamespace(returncode=2, communicate=lambda **kw: ("", "denied"))
        with patch.object(agent.subprocess, "Popen", return_value=failed):
            with self.assertRaises(RuntimeError):
                agent.listening_sockets()
        empty = SimpleNamespace(returncode=1, communicate=lambda **kw: ("", ""))
        with patch.object(agent.subprocess, "Popen", return_value=empty):
            self.assertEqual(agent.listening_sockets(), {})


class AuthenticatedHealthTests(unittest.TestCase):
    def test_private_key_is_used_only_for_authenticated_loopback_health(self):
        import sys
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"data":[{"id":"private-model"}]}')
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as directory, patch.object(sys, "path", [str(HERE), *sys.path]):
                key = Path(directory) / "key"
                key.write_text("test-health-key")
                key.chmod(0o600)
                result = agent.health_check(server.server_port, "/v1/models", 1000, api_key_file=str(key))
                self.assertTrue(result["ok"])
                self.assertEqual(result["model"], "private-model")
                self.assertEqual(calls, ["Bearer test-health-key"])
                key.chmod(0o644)
                self.assertFalse(agent.health_check(server.server_port, "/v1/models", 1000, api_key_file=str(key))["ok"])
                self.assertEqual(calls, ["Bearer test-health-key"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(2)


class StorageCategoryTests(unittest.TestCase):
    @staticmethod
    def du_with(answers):
        """du fake: known calls answer from the table; unknown calls report 0 KB, exit 0."""
        return lambda paths: answers.get(tuple(paths)) or ("\n".join(f"0\t{p}" for p in paths), 0)

    def test_parse_du_output_keeps_paths_with_spaces_and_skips_junk(self):
        sizes = agent.parse_du_output("12\t/Applications\n3456\t/Users/u/Library/Mobile Documents\nnot-a-du-line\n\nab\tcd\n")
        self.assertEqual(sizes, {"/Applications": 12, "/Users/u/Library/Mobile Documents": 3456})

    def test_external_volumes_lists_local_writable_non_tm_mounts_only(self):
        df = ("Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on\n"
              "/dev/disk3s5 1 1 1 1% 512 0 0 /System/Volumes/Data\n"
              "/dev/disk3s3 1 1 1 1% 512 0 0 /Volumes/Recovery\n"
              "/dev/disk5s1 1 1 1 1% 512 0 0 /Volumes/ExternalSSD\n"
              "/dev/disk5s2 1 1 1 1% 512 0 0 /Volumes/My  Space Drive\n"
              "/dev/disk8s1 1 1 1 1% 512 0 0 /Volumes/InstallerDMG\n"
              "/dev/disk9s1 1 1 1 1% 512 0 0 /Volumes/TimeMachine\n"
              "smbfs//u@nas/share 1 1 1 1% 512 0 0 /Volumes/nas\n"
              "/dev/disk6s1 1 1 1 1% 512 0 0 /Volumes/.Spotlight-V100\n"
              "/dev/disk7s1 1 1 1 1% 512 0 0 /Volumes/Backups\n")
        found = agent.external_volumes(
            df,
            exclude_volumes={"/Volumes/Backups"},
            is_readonly=lambda m: m == "/Volumes/InstallerDMG",
            is_timemachine=lambda m: m == "/Volumes/TimeMachine",
        )
        self.assertEqual(found, ["/Volumes/ExternalSSD", "/Volumes/My  Space Drive"])

    def test_disk_stats_supports_root_fallback_and_keeps_spaced_mount_labels(self):
        # Labels must match external_volumes() exactly: categories are joined by label.
        df_text = ("Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on\n"
                   "/dev/disk1s1 200000000 50000000 150000000 25% 512 0 0 /\n"
                   "/dev/disk5s2 1000000 1000 999000 1% 512 0 0 /Volumes/My  Space Drive\n")
        with patch.object(agent, "run", side_effect=lambda cmd, timeout=1: df_text if cmd[0] == "df" else ""):
            disks = agent.disk_stats()
        self.assertEqual([d["label"] for d in disks], ["/", "/Volumes/My  Space Drive"])
        self.assertEqual(agent.external_volumes(df_text, is_readonly=lambda m: False,
                                                is_timemachine=lambda m: False),
                         ["/Volumes/My  Space Drive"])

    def test_internal_volume_documents_residual_scans_top_level_and_excludes_apps_developer(self):
        home = "/Users/alice"
        top_entries = [
            f"{home}/Applications",
            f"{home}/Developer",
            f"{home}/Library",
            f"{home}/Pictures",
            f"{home}/Music",
            f"{home}/Movies",
            f"{home}/.Trash",
            f"{home}/Documents",
            f"{home}/Projects",
        ]
        answers = {
            (f"{home}/Documents", f"{home}/Projects"): (
                f"12000\t{home}/Documents\n30000\t{home}/Projects\n", 0),
        }
        with patch.object(agent.os, "geteuid", return_value=0), \
             patch.object(agent, "console_user_home", return_value=home):
            cats = agent._scan_volume_categories(
                "/System/Volumes/Data",
                dir_state=lambda p: "ok" if p.startswith(home) else "missing",
                du_runner=StorageCategoryTests.du_with(answers),
                list_dir=lambda base: top_entries if base == home else [],
                path_dev=lambda p: 1,
            )
        docs = next(c for c in cats if c["id"] == "documents")
        self.assertEqual(docs, {"id": "documents", "megabytes": 41})

    def test_internal_volume_documents_residual_omitted_when_home_unreadable(self):
        with patch.object(agent.os, "geteuid", return_value=0), \
             patch.object(agent, "console_user_home", return_value="/Users/alice"):
            cats = agent._scan_volume_categories(
                "/System/Volumes/Data",
                dir_state=lambda p: "denied",
                du_runner=lambda paths: ("", 1),
                path_dev=lambda p: 1,
            )
        self.assertEqual([c for c in cats if c["id"] == "documents"], [])

    def test_external_volume_denied_root_emits_restricted_documents(self):
        m = "/Volumes/SSD"
        cats_denied = agent._scan_volume_categories(
            m,
            dir_state=lambda p: "denied" if p == m else "missing",
            du_runner=lambda paths: ("", 1),
            path_dev=lambda p: 2,
        )
        self.assertEqual(cats_denied, [{"id": "documents", "megabytes": 0, "restricted": True}])

        cats_missing = agent._scan_volume_categories(
            m,
            dir_state=lambda p: "missing",
            du_runner=lambda paths: ("", 0),
            path_dev=lambda p: 2,
        )
        self.assertEqual(cats_missing, [])

    def test_external_volume_categories_root_at_the_mount_point_without_double_counting(self):
        m = "/Volumes/SSD"
        existing = {m + "/Applications", m + "/Developer", m + "/.Trashes", m, m + "/Library", m + "/Projects"}
        answers = {
            (m + "/Applications",): (f"12000\t{m}/Applications\n", 0),
            (m + "/Developer",): (f"8000\t{m}/Developer\n", 0),
            (m + "/.Trashes",): (f"800\t{m}/.Trashes\n", 0),
            (m + "/Projects",): (f"69200\t{m}/Projects\n", 0),
        }
        cats = agent._scan_volume_categories(
            m,
            dir_state=lambda p: "ok" if p in existing else "missing",
            du_runner=StorageCategoryTests.du_with(answers),
            list_dir=lambda base: [
                f"{m}/Applications", f"{m}/Developer", f"{m}/Library",
                f"{m}/.Trashes", f"{m}/.Spotlight-V100", f"{m}/Projects",
            ],
            path_dev=lambda p: 2,
        )
        # Applications (12000), Developer (8000), Library, .Trashes (800), and .Spotlight-V100
        # are excluded from Documents -> only Projects (69200 KB ~= 68 MB) counts in Documents.
        self.assertEqual(cats, [
            {"id": "applications", "megabytes": 12},
            {"id": "developer", "megabytes": 8},
            {"id": "documents", "megabytes": 68},
            {"id": "trash", "megabytes": 1},
        ])

    def test_external_denied_directory_marks_category_restricted(self):
        m = "/Volumes/SSD"
        state = lambda p: "denied" if p == m + "/Pictures" else "ok"
        du = lambda paths: (f"12000\t{m}/Applications\n", 1)
        cats = agent._scan_volume_categories(
            m,
            dir_state=state,
            du_runner=du,
            list_dir=lambda base: [f"{m}/Applications", f"{m}/Pictures", f"{m}/Data"],
            path_dev=lambda p: 2,
        )
        self.assertEqual(next(c for c in cats if c["id"] == "photos"),
                         {"id": "photos", "megabytes": 0, "restricted": True})

    def test_external_du_silently_skipping_readable_dir_restricts_it(self):
        m = "/Volumes/SSD"
        answers = {
            (m + "/Applications",): (f"12000\t{m}/Applications\n", 0),
            (m + "/.Trashes",): ("", 0),
            (m + "/Data",): (f"40000\t{m}/Data\n", 0),
        }
        cats = agent._scan_volume_categories(
            m,
            dir_state=lambda p: "ok",
            du_runner=StorageCategoryTests.du_with(answers),
            list_dir=lambda base: [f"{m}/Applications", f"{m}/Library", f"{m}/.Trashes", f"{m}/Data"],
            path_dev=lambda p: 2,
        )
        self.assertTrue(next(c for c in cats if c["id"] == "trash")["restricted"])

    def test_real_chmod_000_directory_is_denied_and_marks_documents_restricted(self):
        with tempfile.TemporaryDirectory() as tmp:
            denied = os.path.join(tmp, "Documents")
            readable = os.path.join(tmp, "Projects")
            os.makedirs(denied)
            os.makedirs(readable)
            with open(os.path.join(readable, "a.bin"), "wb") as handle:
                handle.write(b"x" * (1024 * 1024))
            os.chmod(denied, 0o000)
            try:
                if os.geteuid() != 0:
                    self.assertEqual(agent._dir_state(denied), "denied")
                    self.assertEqual(agent._dir_state(readable), "ok")
                # Even when mocked as non-root or checked via du_runner, denied child sets restricted.
                with patch.object(agent.os, "geteuid", return_value=0), \
                     patch.object(agent, "console_user_home", return_value=tmp):
                    cats = agent._scan_volume_categories(
                        "/System/Volumes/Data",
                        dir_state=(agent._dir_state if os.geteuid() != 0 else (lambda p: "denied" if p == denied else "ok")),
                        du_runner=lambda paths: ("\n".join(f"1024\t{p}" for p in paths), 0),
                        path_dev=lambda p: 1,
                    )
                docs = next(c for c in cats if c["id"] == "documents")
                self.assertEqual(docs["restricted"], True)
            finally:
                os.chmod(denied, 0o700)

    def test_run_du_treats_benign_file_provider_deadlock_as_ok_but_keeps_eperm_nonzero(self):
        deadlock_proc = SimpleNamespace(
            returncode=1,
            communicate=lambda **kw: ("100\t/Users/alice/Drive\n", "du: /Users/alice/Drive/p: Resource deadlock avoided\n"),
        )
        with patch.object(agent.subprocess, "Popen", return_value=deadlock_proc):
            out, code = agent._run_du(["/Users/alice/Drive"])
        self.assertEqual(code, 0)
        self.assertIn("/Users/alice/Drive", out)

        eperm_proc = SimpleNamespace(
            returncode=1,
            communicate=lambda **kw: ("100\t/Users/alice/Documents\n", "du: /Users/alice/Documents: Operation not permitted\n"),
        )
        with patch.object(agent.subprocess, "Popen", return_value=eperm_proc):
            _, code = agent._run_du(["/Users/alice/Documents"])
        self.assertEqual(code, 1)

        mixed_proc = SimpleNamespace(
            returncode=1,
            communicate=lambda **kw: ("", "du: p1: Resource deadlock avoided\ndu: p2: Permission denied\n"),
        )
        with patch.object(agent.subprocess, "Popen", return_value=mixed_proc):
            _, code = agent._run_du(["/Users/alice/Documents"])
        self.assertEqual(code, 1)

    def test_volume_with_nothing_measured_yields_no_entry(self):
        cats = agent._scan_volume_categories(
            "/Volumes/Empty",
            dir_state=lambda p: "missing",
            du_runner=lambda paths: ("", 0),
            path_dev=lambda p: 2,
        )
        self.assertEqual(cats, [])
        self.assertEqual(
            agent.storage_category_scan(
                volumes=["/Volumes/Empty"],
                dir_state=lambda p: "missing",
                du_runner=lambda paths: ("", 0),
                path_dev=lambda p: 2,
            ),
            [],
        )

    def test_scan_walks_internal_and_external_volumes_and_respects_extra_paths_and_st_dev(self):
        home = "/Users/alice"
        m = "/Volumes/SSD"
        cfg = agent.storage_category_config({
            "runtimes": [],
            "storageCategories": {
                "enabled": True,
                "home": home,
                "excludeVolumes": ["/Volumes/SkipMe"],
                "extraPaths": {
                    "models": [f"{home}/work/models", f"{m}/models"],
                },
            },
        })
        assert cfg is not None
        # Nested extraPath inside ~/work must be deducted from Documents (no double-count),
        # and ~/RemoteMount on a different st_dev must not be counted on the internal volume.
        devs = {
            "/System/Volumes/Data": 1,
            f"{home}": 1,
            f"{home}/Pictures": 1,
            f"{home}/work": 1,
            f"{home}/work/models": 1,
            f"{home}/RemoteMount": 99,
            m: 2,
            f"{m}/models": 2,
            f"{m}/Projects": 2,
        }
        answers = {
            (f"{home}/Pictures",): (f"2048\t{home}/Pictures\n", 0),
            (f"{home}/work/models",): (f"10240\t{home}/work/models\n", 0),
            (f"{home}/work",): (f"15360\t{home}/work\n", 0),
            (f"{m}/models",): (f"20480\t{m}/models\n", 0),
            (f"{m}/Projects",): (f"51200\t{m}/Projects\n", 0),
        }
        existing = set(devs)
        result = agent.storage_category_scan(
            volumes=["/System/Volumes/Data", m],
            config=cfg,
            dir_state=lambda p: "ok" if p in existing else "missing",
            du_runner=StorageCategoryTests.du_with(answers),
            list_dir=lambda base: (
                [f"{home}/Pictures", f"{home}/work", f"{home}/RemoteMount"]
                if base == home else [f"{m}/models", f"{m}/Projects"]
            ),
            path_dev=lambda p: devs.get(p),
        )
        self.assertEqual([entry["volume"] for entry in result], ["/System/Volumes/Data", m])
        internal_by_id = {c["id"]: c for c in result[0]["categories"]}
        self.assertEqual(internal_by_id["photos"]["megabytes"], 2)
        self.assertEqual(internal_by_id["models"]["megabytes"], 10)
        # ~/work is 15 MB total minus 10 MB nested models = 5 MB Documents
        self.assertEqual(internal_by_id["documents"]["megabytes"], 5)

        ext_by_id = {c["id"]: c for c in result[1]["categories"]}
        self.assertEqual(ext_by_id["models"]["megabytes"], 20)
        self.assertEqual(ext_by_id["documents"]["megabytes"], 50)

    def test_storage_category_config_parses_boolean_and_object_forms(self):
        self.assertIsNone(agent.storage_category_config({"runtimes": []}))
        self.assertIsNone(agent.storage_category_config({"runtimes": [], "storageCategories": False}))
        self.assertIsNone(agent.storage_category_config({"runtimes": [], "storageCategories": {"enabled": False}}))
        cli = agent.storage_category_config({"runtimes": [], "storageCategories": {"enabled": False, "home": "/Users/bob"}}, cli_enabled=True)
        self.assertEqual(cli["home"], "/Users/bob")
        obj = agent.storage_category_config({
            "runtimes": [],
            "storageCategories": {
                "enabled": True,
                "externalVolumes": False,
                "excludeVolumes": ["/Volumes/TimeMachine/"],
                "extraPaths": {"developer": ["/opt/homebrew"]},
            },
        })
        self.assertFalse(obj["external_volumes"])
        self.assertEqual(obj["exclude_volumes"], {"/Volumes/TimeMachine"})
        self.assertEqual(obj["extra_paths"], {"developer": ["/opt/homebrew"]})

    def _snapshot_with_categories(self, storage_probe, devs=None):
        devs = devs if devs is not None else {"/System/Volumes/Data": 1, "/Volumes/ExternalSSD": 5}
        df = ("Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on\n"
              "/dev/disk3s5 500000000 134227000 365773000 27% 512 0 0 /System/Volumes/Data\n"
              "/dev/disk5s1 1000000000 204800000 795200000 21% 512 0 0 /Volumes/ExternalSSD\n")
        original_run = agent.run
        original_sockets = agent.listening_sockets
        original_probe = agent.probe_reachability
        agent.run = lambda cmd, timeout=1: df if cmd[:1] == ["df"] else ""
        agent.listening_sockets = lambda: {}
        agent.probe_reachability = lambda *a: []
        try:
            with patch.object(agent, "_is_readonly_mount", return_value=False), \
                 patch.object(agent, "_is_timemachine_volume", return_value=False), \
                 patch.object(agent, "_df_row_dev", side_effect=lambda _device, mount: devs.get(mount)):
                return agent.collect_snapshot(
                    INVENTORY, allow_powermetrics=False, cpu_probe=None,
                    storage_probe=storage_probe, procs={}, listeners={},
                )
        finally:
            agent.run = original_run
            agent.listening_sockets = original_sockets
            agent.probe_reachability = original_probe

    def test_categories_attach_to_each_volume_with_per_volume_residual(self):
        probe = SimpleNamespace(
            _config={"external_volumes": True, "exclude_volumes": set()},
            sample=lambda: [
                {"volume": "/System/Volumes/Data", "dev": 1, "categories": [
                    {"id": "applications", "megabytes": 12000},
                    {"id": "trash", "megabytes": 800},
                ]},
                {"volume": "/Volumes/ExternalSSD", "dev": 5, "categories": [
                    {"id": "documents", "megabytes": 100000},
                ]},
            ],
        )
        snap = self._snapshot_with_categories(probe)
        data = next(d for d in snap["disks"] if d["label"] == "/System/Volumes/Data")
        external = next(d for d in snap["disks"] if d["label"] == "/Volumes/ExternalSSD")
        self.assertEqual(data["categories"], [
            {"id": "applications", "megabytes": 12000},
            {"id": "trash", "megabytes": 800},
            {"id": "systemData", "megabytes": 131081 - 12800},
        ])
        self.assertEqual(external["categories"], [
            {"id": "documents", "megabytes": 100000},
            {"id": "systemData", "megabytes": 200000 - 100000},
        ])

    def test_categories_never_attach_to_a_different_disk_at_the_same_mount(self):
        def probe(dev):
            return SimpleNamespace(sample=lambda: [
                {"volume": "/Volumes/ExternalSSD", "dev": dev, "categories": [{"id": "documents", "megabytes": 100000}]},
            ])
        for dev, attached in ((7, False), (None, False), (5, True)):
            with self.subTest(dev=dev):
                snap = self._snapshot_with_categories(probe(dev))
                external = next(d for d in snap["disks"] if d["label"] == "/Volumes/ExternalSSD")
                self.assertEqual("categories" in external, attached)

    def test_df_row_dev_follows_the_rows_device_node(self):
        with patch.object(agent.os, "stat", return_value=SimpleNamespace(st_rdev=42)) as stat_mock:
            self.assertEqual(agent._df_row_dev("disk5s1", "/Volumes/X"), 42)
            stat_mock.assert_called_with("/dev/disk5s1")
        with patch.object(agent, "_path_dev", return_value=9):
            self.assertEqual(agent._df_row_dev("disk3s1s1", "/"), 9)
        with patch.object(agent.os, "stat", side_effect=OSError):
            self.assertIsNone(agent._df_row_dev("disk9s1", "/Volumes/Gone"))

    def test_scan_drops_a_volume_swapped_or_unmounted_while_measuring(self):
        for devs, kept in (([5, 5], True), ([5, 7], False), ([None, None], False), ([5, None], False)):
            with self.subTest(devs=devs):
                reads = iter(devs)
                with patch.object(agent, "_scan_volume_categories",
                                  return_value=[{"id": "documents", "megabytes": 1}]):
                    result = agent.storage_category_scan(["/Volumes/X"], path_dev=lambda _p: next(reads))
                self.assertEqual(result, [{"volume": "/Volumes/X", "dev": 5,
                                           "categories": [{"id": "documents", "megabytes": 1}]}] if kept else [])

    def test_categories_stay_absent_without_probe(self):
        snap = self._snapshot_with_categories(None)
        self.assertTrue(snap["disks"])
        for disk in snap["disks"]:
            self.assertNotIn("categories", disk)
        no_sample = SimpleNamespace(_config={"external_volumes": True}, sample=lambda: None)
        snap = self._snapshot_with_categories(no_sample)
        data = next(d for d in snap["disks"] if d["label"] == "/System/Volumes/Data")
        self.assertNotIn("categories", data)

    def test_started_probe_never_blocks_requests_on_the_first_du(self):
        gate = threading.Event()
        def slow_scan(*args, **kwargs):
            gate.wait(2)
            return [{"volume": "/System/Volumes/Data", "categories": [{"id": "documents", "megabytes": 1}]}]
        probe = agent.StorageCategoryProbe(interval=60)
        with patch.object(agent, "storage_category_scan", side_effect=slow_scan):
            probe.start()
            t0 = time.monotonic()
            sample = probe.sample()
            elapsed = time.monotonic() - t0
            self.assertIsNone(sample)
            self.assertLess(elapsed, 1.0)
        gate.set()
        for _ in range(60):
            if probe.sample() is not None:
                break
            time.sleep(0.05)
        self.assertEqual(probe.sample()[0]["volume"], "/System/Volumes/Data")
        probe.stop()

    def test_probe_retries_at_retry_interval_without_concurrent_scans(self):
        calls = []
        active = 0
        overlap = False
        done = threading.Event()

        def flaky_scan(*args, **kwargs):
            nonlocal active, overlap
            active += 1
            if active > 1:
                overlap = True
            calls.append(time.monotonic())
            try:
                if len(calls) == 1:
                    raise RuntimeError("transient du error")
                done.set()
                return [{"volume": "/System/Volumes/Data", "categories": [{"id": "documents", "megabytes": 3}]}]
            finally:
                active -= 1

        probe = agent.StorageCategoryProbe(interval=60.0, retry_interval=0.05)
        with patch.object(agent, "storage_category_scan", side_effect=flaky_scan):
            probe.start()
            self.assertTrue(done.wait(2.0), "probe did not retry within retry_interval")
            deadline = time.monotonic() + 2.0
            while probe.sample() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            probe.stop()
        self.assertFalse(overlap)
        self.assertGreaterEqual(len(calls), 2)
        self.assertLess(calls[1] - calls[0], 1.0, "retry waited the full interval instead of retry_interval")
        self.assertEqual(probe.sample()[0]["volume"], "/System/Volumes/Data")

    def test_unstarted_probe_computes_inline_for_once_mode(self):
        probe = agent.StorageCategoryProbe(interval=60)
        with patch.object(agent, "storage_category_scan",
                          return_value=[{"volume": "/System/Volumes/Data",
                                         "categories": [{"id": "documents", "megabytes": 5}]}]):
            self.assertEqual(probe.sample(), [{"volume": "/System/Volumes/Data",
                                               "categories": [{"id": "documents", "megabytes": 5}]}])

    def test_tilde_paths_expand_for_root_console_user_headless_and_non_root_agent(self):
        fake = "/Users/consoleuser"
        with patch.object(agent.os, "geteuid", return_value=0), \
             patch.object(agent, "console_user_home", return_value=fake):
            self.assertEqual(agent.expand_category_path("~/Pictures"), fake + "/Pictures")
            self.assertEqual(agent.expand_category_path("~/.Trash"), fake + "/.Trash")
            self.assertEqual(agent.expand_category_path("/Applications"), "/Applications")
        # Root daemon with no logged-in console user must NOT resolve ~ to /var/root.
        with patch.object(agent.os, "geteuid", return_value=0), \
             patch.object(agent, "console_user_home", return_value=None):
            self.assertIsNone(agent.expand_category_path("~/Pictures"))
            self.assertEqual(
                agent._scan_volume_categories("/System/Volumes/Data", dir_state=lambda p: "ok", du_runner=lambda p: ("", 0)),
                [],
            )
        # Non-root user agent uses its own HOME rather than /dev/console.
        with patch.object(agent.os, "geteuid", return_value=501), \
             patch.object(agent, "console_user_home", return_value="/Users/other"), \
             patch.dict(os.environ, {"HOME": "/Users/self"}):
            self.assertEqual(agent.expand_category_path("~/Pictures"), "/Users/self/Pictures")

    def test_internal_scan_roots_at_the_console_user_home(self):
        fake = "/Users/consoleuser"
        calls: list[list[str]] = []
        def du(paths):
            calls.append(list(paths))
            return ("\n".join(f"0\t{p}" for p in paths), 0)
        with patch.object(agent.os, "geteuid", return_value=0), \
             patch.object(agent, "console_user_home", return_value=fake):
            agent._scan_volume_categories(
                "/System/Volumes/Data",
                dir_state=lambda p: "ok" if p == fake + "/Pictures" else "missing",
                du_runner=du,
                path_dev=lambda p: 1,
            )
        self.assertIn([fake + "/Pictures"], calls)

    def test_documents_residual_restricts_when_an_entry_is_missing_from_du_output(self):
        home = "/Users/alice"
        answers = {
            (f"{home}/Desktop", f"{home}/Documents"): (f"700\t{home}/Desktop\n", 0),
        }
        with patch.object(agent.os, "geteuid", return_value=0), \
             patch.object(agent, "console_user_home", return_value=home):
            cats = agent._scan_volume_categories(
                "/System/Volumes/Data",
                dir_state=lambda p: "ok" if p.startswith(home) else "missing",
                du_runner=StorageCategoryTests.du_with(answers),
                list_dir=lambda base: [f"{home}/Desktop", f"{home}/Documents"] if base == home else [],
                path_dev=lambda p: 1,
            )
        self.assertEqual(next(c for c in cats if c["id"] == "documents"),
                         {"id": "documents", "megabytes": 1, "restricted": True})

    def test_resolve_fda_target_is_only_the_installed_bundle(self):
        with tempfile.TemporaryDirectory(dir=HERE / "tests") as directory:
            installed = Path(directory) / agent.BRANDED_APP_BUNDLE_NAME
            installed.mkdir()
            with patch.object(agent, "_signed_with_hardened_runtime", return_value=True):
                self.assertEqual(agent.resolve_fda_target(installed_app=installed), str(installed))
            # A leftover launcher without the Hardened Runtime is never offered.
            with patch.object(agent, "_signed_with_hardened_runtime", return_value=False):
                self.assertIsNone(agent.resolve_fda_target(installed_app=installed))
            # No interpreter fallback, whatever Python is running.
            self.assertIsNone(agent.resolve_fda_target(installed_app=Path(directory) / "Absent.app"))

    def test_setup_fda_opens_the_bundle_and_refuses_without_one(self):
        opened = []
        with patch.object(agent, "_resolve_scan_home", return_value="/Users/alice"), \
             patch.object(agent.sys, "platform", "darwin"), \
             patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SSH_CONNECTION", None)
            app = "/Library/Application Support/ai.onyx.sparkdash-mac-agent/SparkDash Mac Agent.app"
            with patch.object(agent, "resolve_fda_target", return_value=app):
                rc = agent.setup_fda(
                    open_ui=None,
                    opener=lambda cmd, **kw: opened.append(cmd),
                    dir_state=lambda p: "denied" if p.endswith("Documents") else "ok",
                )
                self.assertEqual(rc, 0)
                self.assertEqual(opened, [
                    ["open", "-R", app],
                    ["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"],
                ])
                opened.clear()
                self.assertEqual(agent.setup_fda(open_ui=False, opener=lambda cmd, **kw: opened.append(cmd),
                                                 dir_state=lambda p: "denied"), 0)
                self.assertEqual(opened, [])
            out = io.StringIO()
            with patch.object(agent, "resolve_fda_target", return_value=None), redirect_stdout(out):
                rc = agent.setup_fda(open_ui=True, opener=lambda cmd, **kw: opened.append(cmd),
                                     dir_state=lambda p: "denied")
            self.assertEqual(rc, 1)
            self.assertEqual(opened, [])
            self.assertIn("Do not grant Full Disk Access to python3", out.getvalue())
            self.assertNotIn("Python.app under", out.getvalue())

class EfficiencyAndPowerTests(unittest.TestCase):
    def test_cpu_percent_from_ticks_handles_wraparound_and_zero_delta(self):
        prev = [(0xFFFFFFF0, 10, 100, 0), (50, 50, 100, 0)]
        cur = [(0x00000006, 20, 168, 0), (50, 50, 100, 0)]
        # Core 0: du=22, ds=10, di=68, dn=0 => busy=32/100 = 32.0%
        # Core 1: all deltas 0 => 0.0%
        sample = agent._cpu_percent_from_ticks(prev, cur)
        self.assertEqual(sample["source"], "mach")
        self.assertEqual(sample["perCorePercent"], [32.0, 0.0])
        self.assertEqual(sample["usagePercent"], 16.0)

    def test_native_probes_spawn_zero_background_threads_in_serve_mode(self):
        if agent.sys.platform != "darwin":
            self.skipTest("native macOS Mach/BSD probes require darwin")
        cpu_probe = agent.CpuProbe()
        net_probe = agent.NetworkProbe()
        cpu_probe.start()
        net_probe.start()
        try:
            self.assertIsNone(cpu_probe._thread, "native CpuProbe should not spawn an idle thread")
            self.assertIsNone(net_probe._thread, "native NetworkProbe should not spawn an idle thread")
            sample = cpu_probe.sample()
            self.assertIsNotNone(sample)
            self.assertEqual(sample["source"], "mach")
            self.assertIsInstance(sample["perCorePercent"], list)
            self.assertGreater(len(sample["perCorePercent"]), 0)
            self.assertIsNotNone(net_probe.counters_for("lo0"))
        finally:
            cpu_probe.stop()
            net_probe.stop()

    def test_serve_caches_reuses_static_and_slow_probes_and_scales_on_battery(self):
        battery = [False]
        caches = agent._ServeCaches(battery_check=lambda: battery[0])
        calls = {"n": 0}

        def produce():
            calls["n"] += 1
            return f"v{calls['n']}"

        self.assertEqual(caches.get_or_compute("static", None, produce), "v1")
        self.assertEqual(caches.get_or_compute("static", None, produce), "v1")
        self.assertEqual(calls["n"], 1)

        self.assertEqual(caches.effective_ttl(10.0), 10.0)
        battery[0] = True
        caches._battery_at = None  # force re-check
        self.assertEqual(caches.effective_ttl(10.0), 10.0 * agent.BATTERY_TTL_MULTIPLIER)

    def test_sample_cache_stretches_default_ttl_on_battery_without_marking_stale(self):
        cache = agent.SampleCache({}, False, ttl=agent.SAMPLE_TTL_S)
        cache._caches = agent._ServeCaches(battery_check=lambda: True)
        self.assertEqual(cache._effective_ttl(), agent.BATTERY_SAMPLE_TTL_S)
        cache._sample = {"schema": agent.SCHEMA, "unavailable": []}
        cache._at = 100.0
        with patch.object(agent.time, "monotonic", return_value=104.0):
            resp = cache._response()
        self.assertFalse(resp["sampleStale"], "4s age must stay fresh under 6s battery TTL")

    def test_storage_probe_delta_trigger_rescans_only_changed_volume(self):
        calls = []
        done = threading.Event()

        def fake_scan(volumes=None, config=None):
            calls.append(volumes)
            if volumes is None:
                return [
                    {"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 500}]},
                    {"volume": "/Volumes/MacData", "dev": 2, "categories": [{"id": "documents", "megabytes": 900}]},
                ]
            done.set()
            return [
                {"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 800}]},
            ]

        used_map = {"/System/Volumes/Data": 1000, "/Volumes/MacData": 2000}
        dev_map = {"/System/Volumes/Data": 1, "/Volumes/MacData": 2}
        with patch.object(agent, "storage_category_scan", side_effect=fake_scan), \
             patch.object(agent, "_volume_used_mb", side_effect=lambda m: used_map.get(m)), \
             patch.object(agent, "_df_row_dev", side_effect=lambda d, m: dev_map.get(m)), \
             patch.object(agent, "_is_readonly_mount", return_value=False), \
             patch.object(agent, "_is_timemachine_volume", return_value=False), \
             patch.object(agent.StorageCategoryProbe, "_eligible_scan_volumes",
                          return_value={"/System/Volumes/Data", "/Volumes/MacData"}):
            probe = agent.StorageCategoryProbe(interval=3600.0, delta_mb=128, min_rescan_s=0.0, idle_pause_s=300.0)
            probe.start()
            try:
                deadline = time.monotonic() + 2.0
                while probe.sample() is None and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(len(calls), 1)
                self.assertIsNone(calls[0])

                # Small change (< 128 MB) does not trigger a rescan.
                used_map["/System/Volumes/Data"] = 1050
                self.assertFalse(probe.notify_activity([
                    {"label": "/System/Volumes/Data", "device": "disk3s5", "used": 999999},
                    {"label": "/Volumes/MacData", "device": "disk4s1", "used": 2010},
                ]))

                # Large download (+300 MB) on internal volume wakes a targeted single-volume scan.
                used_map["/System/Volumes/Data"] = 1300
                self.assertTrue(probe.notify_activity([
                    {"label": "/System/Volumes/Data", "device": "disk3s5", "used": 1300},
                    {"label": "/Volumes/MacData", "device": "disk4s1", "used": 2010},
                ]))
                self.assertTrue(done.wait(2.0), "delta-triggered rescan did not run")
                time.sleep(0.05)
                self.assertEqual(calls[1], ["/System/Volumes/Data"])
                by_vol = {v["volume"]: v for v in probe.sample()}
                self.assertEqual(by_vol["/System/Volumes/Data"]["categories"][0]["megabytes"], 800)
                self.assertEqual(by_vol["/Volumes/MacData"]["categories"][0]["megabytes"], 900)
            finally:
                probe.stop()

    def test_storage_probe_respects_exclusions_and_detects_same_path_swap(self):
        calls = []
        swapped_done = threading.Event()

        def fake_scan(volumes=None, config=None):
            calls.append(volumes)
            if volumes is None:
                return [
                    {"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 500}]},
                    {"volume": "/Volumes/Work", "dev": 10, "categories": [{"id": "documents", "megabytes": 400}]},
                ]
            swapped_done.set()
            return [
                {"volume": "/Volumes/Work", "dev": 11, "categories": [{"id": "documents", "megabytes": 410}]},
            ]

        used_map = {"/System/Volumes/Data": 1000, "/Volumes/Work": 2000, "/Volumes/Excluded": 5000}
        dev_map = {"/System/Volumes/Data": 1, "/Volumes/Work": 10, "/Volumes/Excluded": 20}
        cfg = {"external_volumes": True, "exclude_volumes": {"/Volumes/Excluded"}}
        with patch.object(agent, "storage_category_scan", side_effect=fake_scan), \
             patch.object(agent, "_volume_used_mb", side_effect=lambda m: used_map.get(m)), \
             patch.object(agent, "_df_row_dev", side_effect=lambda d, m: dev_map.get(m)), \
             patch.object(agent, "_is_readonly_mount", return_value=False), \
             patch.object(agent, "_is_timemachine_volume", return_value=False), \
             patch.object(agent.StorageCategoryProbe, "_eligible_scan_volumes",
                          return_value={"/System/Volumes/Data", "/Volumes/Work"}):
            probe = agent.StorageCategoryProbe(
                interval=3600.0, config=cfg, delta_mb=128, min_rescan_s=0.0, idle_pause_s=300.0,
            )
            probe.start()
            try:
                deadline = time.monotonic() + 2.0
                while probe.sample() is None and time.monotonic() < deadline:
                    time.sleep(0.01)

                # Excluded and network mounts must never be queued for targeted scans.
                self.assertFalse(probe.notify_activity([
                    {"label": "/Volumes/Excluded", "device": "disk5s1", "used": 5000},
                    {"label": "/Volumes/NAS", "device": "//nas/share", "used": 8000},
                ]))
                self.assertEqual(len(calls), 1)

                # Same-path volume swap (dev 10 -> 11) with identical usage must still rescan.
                dev_map["/Volumes/Work"] = 11
                self.assertTrue(probe.notify_activity([
                    {"label": "/Volumes/Work", "device": "disk6s1", "used": 2000},
                ]))
                self.assertTrue(swapped_done.wait(2.0), "same-path volume swap did not trigger rescan")
                self.assertEqual(calls[1], ["/Volumes/Work"])
            finally:
                probe.stop()

    def test_storage_probe_debounce_holds_when_polled_during_active_scan(self):
        in_scan = threading.Event()
        release_scan = threading.Event()
        calls = []

        def fake_scan(volumes=None, config=None):
            calls.append(volumes)
            if len(calls) == 2:
                in_scan.set()
                release_scan.wait(2.0)
            return [{"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 500}]}]

        used_map = {"/System/Volumes/Data": 1000}
        with patch.object(agent, "storage_category_scan", side_effect=fake_scan), \
             patch.object(agent, "_volume_used_mb", side_effect=lambda m: used_map.get(m)), \
             patch.object(agent, "_df_row_dev", return_value=1), \
             patch.object(agent.StorageCategoryProbe, "_eligible_scan_volumes",
                          return_value={"/System/Volumes/Data"}):
            probe = agent.StorageCategoryProbe(interval=3600.0, delta_mb=128, min_rescan_s=60.0, idle_pause_s=300.0)
            probe.start()
            try:
                deadline = time.monotonic() + 2.0
                while probe.sample() is None and time.monotonic() < deadline:
                    time.sleep(0.01)
                # Simulate >60s elapsed so one delta scan starts.
                probe._last_scan_at = time.monotonic() - 120.0
                used_map["/System/Volumes/Data"] = 1500
                self.assertTrue(probe.notify_activity([{"label": "/System/Volumes/Data", "device": "disk3s5", "used": 1500}]))
                self.assertTrue(in_scan.wait(2.0))
                # Poll again WHILE scan #2 is still running against old baseline: must NOT queue scan #3.
                probe.notify_activity([{"label": "/System/Volumes/Data", "device": "disk3s5", "used": 1500}])
                release_scan.set()
                time.sleep(0.15)
                self.assertEqual(len(calls), 2, "polling during an active scan must not trigger a back-to-back rescan")
            finally:
                release_scan.set()
                probe.stop()

    def test_native_mach_reads_do_not_leak_host_port_send_rights(self):
        if agent.sys.platform != "darwin":
            self.skipTest("Mach port check requires darwin")
        import ctypes
        native = agent._get_native()
        self.assertIsNotNone(native)
        libc = native._libc
        libc.mach_port_get_refs.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_uint)]
        libc.mach_port_get_refs.restype = ctypes.c_int

        def refs():
            r = ctypes.c_uint(0)
            kr = libc.mach_port_get_refs(native._task_port, native._host_port, 0, ctypes.byref(r))
            self.assertEqual(kr, 0)
            return r.value

        before = refs()
        for _ in range(10):
            self.assertIsNotNone(native.vm_stat())
            self.assertIsNotNone(native.cpu_ticks())
        after = refs()
        self.assertEqual(after, before, f"host port send rights leaked: {before} -> {after}")

    def test_serve_caches_caps_battery_powermetrics_ttl_and_force_invalidates_route(self):
        caches = agent._ServeCaches(battery_check=lambda: True)
        val, age = caches.get_or_compute_with_age(
            "powermetrics", agent.POWERMETRICS_TTL_S, lambda: "pm1",
            max_battery_ttl=agent.POWERMETRICS_BATTERY_TTL_S,
        )
        self.assertEqual((val, age), ("pm1", 0.0))
        # At 9s (> POWERMETRICS_BATTERY_TTL_S=8s), battery cache must expire instead of 10s+.
        caches._entries["powermetrics"] = (time.monotonic() - 9.0, "pm1")
        val2, age2 = caches.get_or_compute_with_age(
            "powermetrics", agent.POWERMETRICS_TTL_S, lambda: "pm2",
            max_battery_ttl=agent.POWERMETRICS_BATTERY_TTL_S,
        )
        self.assertEqual((val2, age2), ("pm2", 0.0))

        # Forced SampleCache.get(force=True) invalidates cached default_interface.
        caches.get_or_compute("default_interface", 30.0, lambda: "en0")
        caches.invalidate("default_interface", "powermetrics")
        self.assertNotIn("default_interface", caches._entries)
        self.assertNotIn("powermetrics", caches._entries)

    def test_storage_probe_poll_during_periodic_full_scan_does_not_retrigger_scan(self):
        probe = agent.StorageCategoryProbe(interval=60.0, delta_mb=128, min_rescan_s=60.0)
        probe._sample = [{"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 100}]}]
        probe._last_scan_at = time.monotonic() - 120.0  # overdue periodic interval
        probe._scanning = set()  # full scan currently running
        probe._wake.clear()
        with patch.object(agent, "_volume_used_mb", return_value=1000), \
             patch.object(agent, "_df_row_dev", return_value=1):
            woke = probe.notify_activity([{"label": "/System/Volumes/Data", "device": "disk3s5", "used": 1000}])
        self.assertFalse(woke, "poll during an active full scan must not wake a second full scan")
        self.assertFalse(probe._wake.is_set())

    def test_storage_probe_refresh_drops_network_shares_and_clears_baseline_on_discarded_swap(self):
        probe = agent.StorageCategoryProbe(interval=3600.0, delta_mb=128, min_rescan_s=0.0)
        probe._sample = [
            {"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 100}]},
            {"volume": "/Volumes/Work", "dev": 10, "categories": [{"id": "documents", "megabytes": 200}]},
        ]
        probe._volume_used_mb = {"/System/Volumes/Data": 1000, "/Volumes/Work": 2000}
        probe._volume_dev = {"/System/Volumes/Data": 1, "/Volumes/Work": 10}
        probe._last_scan_at = time.monotonic() - 120.0

        # Network share "/Volumes/NetShare" with stripped device "disk7" is filtered out by df -kl.
        with patch.object(agent.StorageCategoryProbe, "_eligible_scan_volumes",
                          return_value={"/System/Volumes/Data", "/Volumes/Work"}), \
             patch.object(agent, "storage_category_scan", return_value=[]) as scan_mock:
            self.assertTrue(probe._refresh(volumes=["/Volumes/NetShare"]))
            scan_mock.assert_not_called()

        # When targeted scan discards "/Volumes/Work" (mid-scan swap: dev 10 -> 11), both baselines
        # are cleared so the next poll re-queues it even at the same used MB.
        dev_seq = iter([10, 11])
        with patch.object(agent.StorageCategoryProbe, "_eligible_scan_volumes",
                          return_value={"/System/Volumes/Data", "/Volumes/Work"}), \
             patch.object(agent, "_path_dev", side_effect=lambda _m: next(dev_seq)), \
             patch.object(agent, "storage_category_scan", return_value=[]):
            self.assertTrue(probe._refresh(volumes=["/Volumes/Work"]))
        self.assertNotIn("/Volumes/Work", probe._volume_used_mb)
        self.assertNotIn("/Volumes/Work", probe._volume_dev)
        with patch.object(agent, "_volume_used_mb", return_value=2000), \
             patch.object(agent, "_df_row_dev", return_value=11), \
             patch.object(agent, "_is_readonly_mount", return_value=False), \
             patch.object(agent, "_is_timemachine_volume", return_value=False):
            self.assertTrue(probe.notify_activity([{"label": "/Volumes/Work", "device": "disk6s1", "used": 2000}]))
            self.assertIn("/Volumes/Work", probe._pending_volumes)

    def test_storage_probe_stable_empty_volume_keeps_baseline_without_rescan_loop(self):
        probe = agent.StorageCategoryProbe(interval=3600.0, delta_mb=128, min_rescan_s=0.0)
        probe._sample = [
            {"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 100}]},
        ]
        probe._volume_used_mb = {"/System/Volumes/Data": 1000}
        probe._volume_dev = {"/System/Volumes/Data": 1}
        probe._last_scan_at = time.monotonic() - 120.0

        # Stable empty external volume (dev stays 30, 0 categories returned): baseline must be kept.
        with patch.object(agent.StorageCategoryProbe, "_eligible_scan_volumes",
                          return_value={"/System/Volumes/Data", "/Volumes/Empty"}), \
             patch.object(agent, "_path_dev", return_value=30), \
             patch.object(agent, "_volume_used_mb", return_value=50), \
             patch.object(agent, "storage_category_scan", return_value=[]):
            self.assertTrue(probe._refresh(volumes=["/Volumes/Empty"]))
        self.assertEqual(probe._volume_used_mb.get("/Volumes/Empty"), 50)
        self.assertEqual(probe._volume_dev.get("/Volumes/Empty"), 30)

        # Subsequent polls at the same device & usage must NOT re-queue "/Volumes/Empty".
        probe._last_scan_at = time.monotonic() - 120.0
        with patch.object(agent, "_volume_used_mb", return_value=50), \
             patch.object(agent, "_df_row_dev", return_value=30), \
             patch.object(agent, "_is_readonly_mount", return_value=False), \
             patch.object(agent, "_is_timemachine_volume", return_value=False):
            self.assertFalse(probe.notify_activity([{"label": "/Volumes/Empty", "device": "disk8s1", "used": 50}]))
            self.assertNotIn("/Volumes/Empty", probe._pending_volumes)

    def test_sample_cache_hit_touches_activity_outside_lock_without_statvfs(self):
        probe = agent.StorageCategoryProbe(interval=3600.0)
        cache = agent.SampleCache({}, False, storage_probe=probe, ttl=60.0)
        cache._sample = {
            "schema": agent.SCHEMA,
            "disks": [{"label": "/Volumes/StalledNFS", "device": "//nas/share", "used": 100}],
            "unavailable": [],
        }
        cache._at = time.monotonic()
        lock_held_during_touch = []
        orig_touch = probe.touch_activity

        def spy_touch():
            # If SampleCache._lock were held, non-blocking acquire would fail.
            acquired = cache._lock.acquire(blocking=False)
            lock_held_during_touch.append(not acquired)
            if acquired:
                cache._lock.release()
            return orig_touch()

        with patch.object(probe, "touch_activity", side_effect=spy_touch), \
             patch.object(agent, "_volume_used_mb", side_effect=AssertionError("cache hit must not call statvfs")):
            resp = cache.get()
        self.assertEqual(resp["schema"], agent.SCHEMA)
        self.assertEqual(lock_held_during_touch, [False])

    def test_sample_cache_hit_returns_immediately_while_refresh_statvfs_is_stalled(self):
        probe = agent.StorageCategoryProbe(interval=3600.0)
        cache = agent.SampleCache({}, False, storage_probe=probe, ttl=60.0)
        cache._sample = {"schema": agent.SCHEMA, "disks": [], "unavailable": []}
        cache._at = time.monotonic()

        in_statvfs = threading.Event()
        release_statvfs = threading.Event()

        def stalled_used_mb(_mount):
            in_statvfs.set()
            release_statvfs.wait(2.0)
            return 1000

        with patch.object(agent, "storage_category_scan",
                          return_value=[{"volume": "/System/Volumes/Data", "dev": 1, "categories": [{"id": "documents", "megabytes": 100}]}]), \
             patch.object(agent, "_volume_used_mb", side_effect=stalled_used_mb):
            refresh_thread = threading.Thread(target=probe._refresh, daemon=True)
            refresh_thread.start()
            try:
                self.assertTrue(in_statvfs.wait(2.0), "refresh did not reach statvfs")
                started = time.monotonic()
                resp = cache.get()
                elapsed = time.monotonic() - started
                self.assertEqual(resp["schema"], agent.SCHEMA)
                self.assertLess(elapsed, 0.25, "cache hit blocked on stalled refresh statvfs")
            finally:
                release_statvfs.set()
                refresh_thread.join(2.0)

    def test_sample_cache_advances_gpu_sample_age_without_mutating_cached_sample(self):
        cache = agent.SampleCache({}, True, ttl=60.0)
        cache._sample = {
            "schema": agent.SCHEMA,
            "gpu": {"powermetrics": "ok", "sampleAgeSeconds": 3.5},
            "unavailable": [],
        }
        cache._at = 100.0
        with patch.object(agent.time, "monotonic", return_value=106.0):
            resp = cache._response()
        self.assertEqual(resp["gpu"]["sampleAgeSeconds"], 9.5)
        self.assertEqual(cache._sample["gpu"]["sampleAgeSeconds"], 3.5)

    def test_du_command_uses_taskpolicy_background_and_nice_on_macos(self):
        with patch.object(agent.sys, "platform", "darwin"), \
             patch.object(agent.os.path, "exists", return_value=True):
            cmd = agent._du_command(["/Applications"])
        self.assertEqual(cmd, ["/usr/sbin/taskpolicy", "-b", "/usr/bin/nice", "-n", "19", "du", "-xsk", "--", "/Applications"])

    def test_launchd_plists_enable_background_and_low_priority_io(self):
        for name in ("ai.onyx.sparkdash-mac-agent.plist", "ai.onyx.sparkdash-mac-agent.privileged.plist"):
            text = (HERE / name).read_text(encoding="utf-8")
            self.assertIn("<key>ProcessType</key>\n    <string>Background</string>", text, name)
            self.assertIn("<key>LowPriorityIO</key>\n    <true/>", text, name)
            self.assertIn("<key>LowPriorityBackgroundIO</key>\n    <true/>", text, name)


if __name__ == "__main__":
    unittest.main()
