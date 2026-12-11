/**
 * A path as it can be pasted into a shell: as it is when it holds only plain path characters, else quoted. Double
 * quotes unless something in it means more inside them (`$`, a backtick, `"`, `\` or `!` on macOS and Linux);
 * then single quotes. Windows paths are double-quoted as written, since `"` can't be in a Windows file name.
 */
export function shellPath(p: string): string {
  if (/^[\w./:@~+-]+$/.test(p)) return p;
  if (process.platform === "win32" || !/["$`\\!]/.test(p)) return `"${p}"`;
  return `'${p.replaceAll("'", `'\\''`)}'`;
}

/** ` --workspace <file>` for a hint that names a workspace run, or nothing for a single-repo run. */
export const workspaceArg = (file: string | undefined): string => (file === undefined ? "" : ` --workspace ${shellPath(file)}`);
