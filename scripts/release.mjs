#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const bump = process.argv[2] ?? "patch";
if (!["patch", "minor", "major"].includes(bump)) {
  console.error("Usage: pnpm release [patch|minor|major]");
  process.exit(1);
}

function run(command, args) {
  execFileSync(command, args, { stdio: "inherit" });
}

const branch = execFileSync("git", ["branch", "--show-current"], {
  encoding: "utf8",
}).trim();
if (branch !== "main") {
  console.error(`Release from main, not ${branch || "detached HEAD"}.`);
  process.exit(1);
}

const dirty = execFileSync("git", ["status", "--porcelain"], {
  encoding: "utf8",
}).trim();
if (dirty) {
  console.error("Working tree is not clean. Commit or stash changes first.");
  process.exit(1);
}

run("pnpm", ["test"]);
run("pnpm", ["typecheck"]);
run("pnpm", ["lint"]);

run("npm", ["version", bump, "-m", "release: v%s"]);
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const tag = `v${version}`;

run("git", ["push", "--follow-tags"]);
try {
  run("gh", ["release", "create", tag, "--generate-notes", "--verify-tag"]);
} catch {
  console.error(
    `Tag ${tag} was pushed, but release creation failed. Retry: gh release create ${tag} --generate-notes --verify-tag`,
  );
  process.exit(1);
}
console.log(
  `Released ${tag}. GitHub Actions publishes nu-pi@${version} to npm.`,
);
