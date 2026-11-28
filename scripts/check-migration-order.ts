// CI: the migrations this commit adds are numbered above its first parent's highest (packages/control/src/
// migration-order.ts). On a pull request CI checks out the merge ref, whose first parent is the base branch as it
// is now; on main, a squash merge's first parent is main before it. Needs the parent (checkout fetch-depth 2).
import { execFileSync } from "node:child_process";
import { migrationOrderProblems } from "../packages/control/src/migration-order.ts";

const DIR = "packages/control/migrations";
const names = (rev: string) =>
  execFileSync("git", ["ls-tree", "--name-only", `${rev}:${DIR}`], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".sql"));
const problems = migrationOrderProblems(names("HEAD^1"), names("HEAD"));
for (const p of problems) console.error(`migration order: ${p}`);
if (problems.length > 0) process.exit(1);
console.log(`migration order: ok (${names("HEAD").length} migrations; none added at or below HEAD^1's highest)`);
