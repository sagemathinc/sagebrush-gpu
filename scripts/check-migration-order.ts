// CI: the migrations this commit adds are numbered above its first parent's highest (packages/control/src/
// migration-order.ts). On a pull request CI checks out the merge ref, whose first parent is the base branch as it
// is now; on main, a squash merge's first parent is main before it. Needs the parent (checkout fetch-depth 2).
// Main takes squash merges only (no merge queue; owners merge with --match-head-commit), so each push to main is one
// commit and is checked whole (SEC's N3). Two PRs each adding the same next number can both pass against an old
// main (SEC's N1): main's own push run then fails, and the D1 scripts' prefix rule refuses the database step; the
// owner merges main in and re-runs CI before merging, so the PR's merge ref is main as it is then.
import { execFileSync } from "node:child_process";
import { migrationOrderProblems } from "../packages/control/src/migration-order.ts";

const DIR = "packages/control/migrations";
const names = (rev: string) =>
  execFileSync("git", ["ls-tree", "--name-only", `${rev}:${DIR}`], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".sql"));
const edited = execFileSync("git", ["diff", "--name-only", "--diff-filter=M", "HEAD^1", "HEAD", "--", DIR], { encoding: "utf8" })
  .split("\n").filter((f) => f.endsWith(".sql")).map((f) => f.slice(DIR.length + 1));
const problems = migrationOrderProblems(names("HEAD^1"), names("HEAD"), edited);
for (const p of problems) console.error(`migration order: ${p}`);
if (problems.length > 0) process.exit(1);
console.log(`migration order: ok (${names("HEAD").length} migrations; none added at or below HEAD^1's highest)`);
