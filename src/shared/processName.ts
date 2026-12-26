/**
 * Short program name for a GPU process.
 * nvidia-smi reports some processes (desktop GPU clients such as a browser's GPU process) by their whole
 * command line: "/opt/brave.com/brave/brave --type=gpu-process …" -> "brave".
 * Windows paths keep their spaces: "C:\Program Files\App\app.exe --flag" -> "app.exe".
 * Placeholders such as "[Not Found]" are returned unchanged.
 * Names the collector already enriched ("engine · model") are short as they are:
 * the whitespace split below would strip the " · qualifier", so they pass through whole.
 */
export function shortProcessName(name: string): string {
  const s = name.trim();
  if (!s || s.startsWith("[")) return s;
  if (s.includes(" · ")) return s;
  const exe = /^"?(.*?\.exe)(?=["\s]|$)/i.exec(s);
  const program = exe ? exe[1] : s.split(/\s+/)[0];
  return program.split(/[\\/]/).pop() || s;
}
