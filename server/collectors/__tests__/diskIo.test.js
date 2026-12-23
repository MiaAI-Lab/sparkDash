import { test } from "node:test";
import { strict as assert } from "node:assert";
import { SystemCollector } from "../SystemCollector.js";

const MARKER = "---sparkdash-block-io---";
const DF = [
  "Filesystem     Type     1B-blocks         Used     Available Use% Mounted on",
  "/dev/nvme0n1p2 ext4  1000000000000 400000000000  600000000000  40% /",
  "/dev/nvme0n1p1 vfat      536870912     10000000     526870912   2% /boot/efi",
  "/dev/nvme1n1p1 ext4  2000000000000 500000000000 1500000000000  25% /data",
].join("\n");

/** `name` + the kernel's stat fields, where the 3rd is sectors read and the 7th sectors written. */
const stat = (name, read, written) => `${name} 100 0 ${read} 0 50 0 ${written} 0 0 0 0`;
const output = (nvme0, nvme1) =>
  [DF, MARKER, stat("nvme0n1", nvme0.read, nvme0.written), stat("nvme1n1", nvme1.read, nvme1.written), stat("loop0", 1, 1)].join("\n");

const remote = () => new SystemCollector({ id: "worker", isLocal: false, ssh: { host: "10.0.0.2", user: "me" } });

test("remote units report disk read/write speed from the block-device counters", () => {
  const c = remote();
  const first = c._parseRemoteStorage(output({ read: 1000, written: 2000 }, { read: 0, written: 0 }), 10_000);
  assert.deepEqual(first.map((d) => [d.label, d.readSpeed, d.writeSpeed]), [["/", 0, 0], ["/data", 0, 0]]);

  // 5 s later: +20480 sectors read (10 MiB) and +40960 written (20 MiB) on nvme0n1, +2048 read on nvme1n1.
  const second = c._parseRemoteStorage(output({ read: 21_480, written: 42_960 }, { read: 2048, written: 0 }), 15_000);
  const root = second.find((d) => d.label === "/");
  assert.equal(root.readSpeed, 2 * 1024 * 1024);
  assert.equal(root.writeSpeed, 4 * 1024 * 1024);
  const data = second.find((d) => d.label === "/data");
  assert.equal(data.readSpeed, Math.round((2048 * 512) / 5));
  assert.equal(data.writeSpeed, 0);
});

test("a remote unit that returns no counters still lists its disks, at 0", () => {
  const disks = remote()._parseRemoteStorage(DF, 1000);
  assert.equal(disks.length, 2);
  assert.ok(disks.every((d) => d.readSpeed === 0 && d.writeSpeed === 0));
});

test("two mounts on one disk, read within a poll, share its rate instead of the second reading 0", () => {
  const c = remote();
  c._diskRate("nvme0n1", 0, 0, 10_000);
  const a = c._diskRate("nvme0n1", 20_480, 0, 15_000);
  const b = c._diskRate("nvme0n1", 20_480, 0, 15_003);
  assert.equal(a.readSpeed, 2 * 1024 * 1024);
  assert.deepEqual(b, a);
  // The next poll still measures from the first sample of the previous one.
  const next = c._diskRate("nvme0n1", 20_480, 0, 20_000);
  assert.equal(next.readSpeed, 0);
});

test("a counter that went backwards (device reset) reads 0, not a negative speed", () => {
  const c = remote();
  c._diskRate("sda", 5000, 5000, 1000);
  assert.deepEqual(c._diskRate("sda", 10, 10, 6000), { readSpeed: 0, writeSpeed: 0 });
});

test("a NAS lists each filesystem once: container bind mounts and /tmp loop images are dropped", () => {
  const df = [
    "Filesystem             Type  1B-blocks          Used     Available Use% Mounted on",
    "/dev/md0               ext4  8378122240  1561346048  6698000384  19% /",
    "/dev/loop0             ext4  27652096    786432      24680448     4% /tmp/SynologyAuthService",
    "/dev/mapper/cachedev_0 btrfs 7676724305920 4881250000000 2795474305920 64% /volume1/@appdata/ContainerManager/all_shares/camera",
    "/dev/mapper/cachedev_0 btrfs 7676724305920 4881250000000 2795474305920 64% /volume1",
    "/dev/mapper/cachedev_0 btrfs 7676724305920 4881250000000 2795474305920 64% /volume1/@appdata/ContainerManager/all_shares/docker",
  ].join("\n");
  const nas = new SystemCollector({ id: "nas", kind: "nas", isLocal: false, ssh: { host: "10.0.0.20", user: "me" } });
  assert.deepEqual(nas._parseRemoteStorage(df, 0).map((d) => d.label), ["/", "/volume1"]);
  // Other kinds keep every mount, as before.
  assert.equal(remote()._parseRemoteStorage(df, 0).length, 5);
});

test("a device-mapper volume (DSM cachedev, LVM) reads its rate from the dm-N counters", () => {
  const df = [
    "Filesystem              Type  1B-blocks         Used     Available Use% Mounted on",
    "/dev/mapper/cachedev_0  btrfs 10000000000000 6400000000000 3600000000000 64% /volume1",
  ].join("\n");
  const io = (sectors) => [df, MARKER, stat("dm-4", sectors, sectors), "@dm dm-4 cachedev_0"].join("\n");
  const c = remote();
  c._parseRemoteStorage(io(1000), 10_000);
  const [vol] = c._parseRemoteStorage(io(2024), 11_000);
  assert.equal(vol.readSpeed, 1024 * 512);
  assert.equal(vol.writeSpeed, 1024 * 512);
});

test("remote storage attaches per-device hwmon temperatures from @temp markers", () => {
  const df = [
    "Filesystem      Type  1B-blocks         Used     Available Use% Mounted on",
    "/dev/nvme0n1p2  ext4  1000000000000 500000000000 500000000000  50% /",
    "/dev/sda1       xfs   2000000000000 400000000000 1600000000000 20% /data",
  ].join("\n");
  const out = [
    df,
    MARKER,
    stat("nvme0n1", 1000, 1000),
    "@temp nvme0n1 37850 82850 84850",
    stat("sda", 500, 500),
    "@temp sda 0 - -",
  ].join("\n");
  const [root, data] = remote()._parseRemoteStorage(out, 10_000);
  assert.equal(root.temperatureC, 37.9);
  assert.equal(root.tempWarnC, 82.9);
  assert.equal(root.tempCritC, 84.9);
  assert.equal(data.temperatureC, undefined);
});

test("remote storage probe uses find instead of bare hwmon shell globs (zsh safe)", async () => {
  let seenCmd = "";
  const c = remote();
  await c._getRemoteStorage(async (_spark, cmd) => {
    seenCmd = cmd;
    return "";
  });
  assert.match(seenCmd, /find "\$d\/device\/" -maxdepth 2 -name "hwmon\[0-9\]\*"/);
  assert.doesNotMatch(seenCmd, /for h in "\$d"\/device\/hwmon/);
});
