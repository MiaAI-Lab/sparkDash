import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolated settings file: the collector module reads settings at import time.
const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-disk-settings-"));
process.env.SETTINGS_JSON_PATH = path.join(settingsDir, "settings.json");
const { SystemCollector } = await import("../SystemCollector.js");
const { loadSettings } = await import("../../settings.js");
loadSettings();

const LSBLK = [
  'NAME="nvme0n1p2" SIZE="32G" MOUNTPOINT="[SWAP]" FSTYPE="swap"',
  'NAME="nvme0n1p3" SIZE="500G" MOUNTPOINT="/" FSTYPE="ext4"',
  'NAME="sdb1" SIZE="2T" MOUNTPOINT="/mnt/disk1" FSTYPE="xfs"',
].join("\n");

function collector() {
  const c = new SystemCollector({ id: "t", kind: "host", host: "10.0.0.2", lanIp: "10.0.0.2" });
  c._execOnHost = async () => LSBLK;
  c._statfs = async () => ({ blocks: 1000, bsize: 4096, bfree: 400, bavail: 400 });
  return c;
}

test("swap pseudo-mounts are skipped instead of sampled", async () => {
  const sampled = [];
  const c = collector();
  c._statfs = async (p) => {
    sampled.push(p);
    return { blocks: 1000, bsize: 4096, bfree: 400, bavail: 400 };
  };

  const disks = await c._getDiskUsage();

  assert.deepEqual(sampled, ["/", "/mnt/disk1"]);
  assert.deepEqual(
    disks.map((d) => d.label),
    ["/", "/mnt/disk1"]
  );
});

test("a swap file system is skipped even when it has a real mount point", async () => {
  const c = collector();
  c._execOnHost = async () =>
    ['NAME="sda2" SIZE="8G" MOUNTPOINT="/swapfile" FSTYPE="swap"', 'NAME="sda3" SIZE="100G" MOUNTPOINT="/" FSTYPE="ext4"'].join("\n");

  const disks = await c._getDiskUsage();
  assert.equal(disks.length, 1);
  assert.equal(disks[0].label, "/");
});
