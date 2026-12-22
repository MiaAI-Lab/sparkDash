import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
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

// BusyBox `df -k -T -P` on QNAP QTS 5.2: rows from a real capture, with a made-up overlay id
// and two made-up network mounts.
const BUSYBOX_DF = [
  "Filesystem           Type       1024-blocks    Used Available Capacity Mounted on",
  "none                 tmpfs         304128    269248     34880  89% /",
  "devtmpfs             devtmpfs     8285248         0   8285248   0% /dev",
  "/dev/loop0           ext3          124832     96760     28072  78% /usr",
  "/dev/md9             ext3          505300    290012    215288  57% /mnt/HDA_ROOT",
  "/dev/md13            ext4          426984    362216     64768  85% /mnt/ext",
  "/dev/mapper/cachedev1  ext4       46435197480  33085720 46401571088   0% /share/CACHEDEV1_DATA",
  "tmpfs                tmpfs          49152       512     48640   1% /share/CACHEDEV1_DATA/.samba/lock/msg.lock",
  "overlay              overlay    46435197480  33085720 46401571088   0% /share/CACHEDEV1_DATA/Container/overlay2/0123abcd/merged",
  "backup:/export       nfs        1000000000 500000000 500000000  50% /share/external/nfs",
  "//backup/share       cifs       1000000000 500000000 500000000  50% /share/external/smb",
].join("\n");
const QTS_DISKS = [
  ["md9", "/mnt/HDA_ROOT", 493, 283, 210, 57],
  ["md13", "/mnt/ext", 417, 354, 63, 85],
  ["cachedev1", "/share/CACHEDEV1_DATA", Math.round(46435197480 / 1024), Math.round(33085720 / 1024), Math.round(46401571088 / 1024), 0],
];
const qnap = () => new SystemCollector({ id: "qnap", kind: "nas", isLocal: false, ssh: { host: "10.0.0.21", user: "me" } });
const sizes = (disks) => disks.map((d) => [d.device, d.label, d.total, d.used, d.available, d.percentage]);

test("BusyBox df (QNAP QTS): 1024-byte blocks become MB; pseudo, container and network mounts are dropped", () => {
  assert.deepEqual(sizes(qnap()._parseRemoteStorage(BUSYBOX_DF, 0)), QTS_DISKS);
});

test("BusyBox df lists a filesystem once per mount: the fallback keeps one entry, as GNU df does", () => {
  const df = [
    "Filesystem           Type       1024-blocks    Used Available Capacity Mounted on",
    "/dev/sda1            ext4         1048576    524288    524288  50% /srv/data/app",
    "/dev/sda1            ext4         1048576    524288    524288  50% /srv",
    "/dev/sda1            ext4         1048576    524288    524288  50% /srv/data",
  ].join("\n");
  // Not a NAS: the one-entry rule comes with the fallback, the shortest mount path wins.
  assert.deepEqual(remote()._parseRemoteStorage(df, 0).map((d) => [d.label, d.total]), [["/srv", 1024]]);
});

test("the storage command asks again as df -k -T -P only when the GNU form printed nothing", async () => {
  // The command runs under sh with `df` replaced by a shell function, and reads no real /sys/block.
  const storage = (collector, df) =>
    collector._getRemoteStorage(async (_spark, cmd) =>
      execFileSync("sh", ["-c", `${df}\n${cmd.replaceAll("/sys/block", "/nonexistent/sys/block")}`], { encoding: "utf8" })
    );

  // GNU df exits 1 when one mount cannot be read, with its listing still printed: no second ask.
  const gnu = await storage(
    remote(),
    `df() { case "$*" in *-B1*) ;; *) echo "Filesystem Type 1024-blocks Used Available Capacity Mounted on"; echo "/dev/sdz ext4 1 1 1 1% /asked-again"; return 0;; esac
echo "Filesystem     Type 1B-blocks Used Available Use% Mounted on"
echo "/dev/sda1 ext4 2097152000 1048576000 1048576000 50% /"
return 1; }`
  );
  assert.deepEqual(gnu.map((d) => [d.label, d.total, d.used]), [["/", 2000, 1000]]);

  // BusyBox 1.24.1 printed nothing for the GNU form; this stand-in answers only the second.
  const busybox = await storage(
    qnap(),
    `df() { [ "$*" = "-k -T -P" ] || { echo "df: invalid option" >&2; return 1; }
cat <<'DF'
${BUSYBOX_DF}
DF
}`
  );
  assert.deepEqual(sizes(busybox), QTS_DISKS);
});
