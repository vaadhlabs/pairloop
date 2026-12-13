/** The run was refused before it started: not a repo, dirty tree, unknown or finished run, a worktree that can't be made. */
export class RunRefused extends Error {
  /** `cap`: a spend cap has no room left, so no call could be made. */
  constructor(message: string, readonly why?: "cap") {
    super(message);
    this.name = "RunRefused";
  }
}
