/** The run was refused before it started: not a repo, dirty tree, unknown or finished run, a worktree that can't be made. */
export class RunRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunRefused";
  }
}
