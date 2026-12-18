/**
 * Shared "main disk" policy used by the Overview SparkCard, the Storage
 * Manager card, the summary and the server. Upstream v2.91.0 ships the
 * .d.ts, fixtures and tests but still not this implementation, so it is
 * reconstructed here against the public contract in mainFilesystem.d.ts
 * and the layouts in mainFilesystem.fixtures.json.
 */

export interface FilesystemView {
  mount: string;
  device?: string | null;
  totalBytes: number;
}

/** True for EFI/boot/snap mounts that are never the "main disk". */
export function isSystemMount(mount: unknown): boolean {
  if (typeof mount !== "string" || mount.length === 0) return true;
  if (mount === "/boot" || mount === "/efi" || mount === "/snap") return true;
  return (
    mount.startsWith("/boot/") ||
    mount.startsWith("/efi/") ||
    mount.startsWith("/snap/") ||
    mount.startsWith("/var/snap/")
  );
}

export function statusView(f: { source: string; mount: string; totalBytes: number }): FilesystemView {
  return { mount: f.mount, device: f.source, totalBytes: f.totalBytes };
}

export function metricsView(d: { device: string; label: string; total: number }): FilesystemView {
  return { mount: d.label, device: d.device, totalBytes: d.total };
}

/**
 * Pick the main filesystem row. Prefer the (biggest) row mounted at "/",
 * otherwise the biggest data mount; ties break on the alphabetically
 * first mount path so every view agrees.
 */
export function mainFilesystem<T>(items: readonly T[] | null | undefined, view: (item: T) => FilesystemView): T | null {
  if (!Array.isArray(items)) return null;
  let best: T | null = null;
  let bestScore: { root: boolean; bytes: number; mount: string } | null = null;
  for (const item of items) {
    const v = view(item);
    if (!v || isSystemMount(v.mount)) continue;
    const score = { root: v.mount === "/", bytes: v.totalBytes || 0, mount: v.mount };
    const better =
      !bestScore ||
      score.root > bestScore.root ||
      (score.root === bestScore.root &&
        (score.bytes > bestScore.bytes || (score.bytes === bestScore.bytes && score.mount < bestScore.mount)));
    if (better) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}
