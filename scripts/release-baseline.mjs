import { execFileSync } from "node:child_process";

export function releaseBaseline(ref, path) {
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
  let commit;
  try { commit = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], options).trim(); }
  catch { throw new Error("The release baseline commit could not be verified."); }
  let entry;
  try { entry = execFileSync("git", ["ls-tree", "--full-tree", commit, "--", path], options).trim(); }
  catch { throw new Error("The release baseline tree could not be inspected."); }
  if (!entry) return { commit, manifest: null };
  try { return { commit, manifest: execFileSync("git", ["show", `${commit}:${path}`], options) }; }
  catch { throw new Error("The release baseline manifest could not be read."); }
}
