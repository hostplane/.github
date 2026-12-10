// Claude Code PreToolUse hook and git commit-msg hook for the Hostplane repositories.
// The same file is kept in every repository (.claude/hooks/attribution-guard.mjs) so that local and
// cloud sessions apply the same rules:
//   - commit messages, pull requests, issues and comments carry no tool signature, session link or
//     co-author trailer;
//   - branches on GitHub take a Conventional Commits type prefix (feat/, fix/, docs/, chore/, ci/),
//     never claude/. A local branch may keep any name; only the pushed name and the pull request
//     head are checked.
//
// Usage:
//   node attribution-guard.mjs              PreToolUse hook (event JSON on stdin); exit code 2 blocks the call.
//   node attribution-guard.mjs commit-msg <file>
//                                           Removes attribution lines from the commit message file.
// The hidden "claude-projects-attribution" comment is not visible on GitHub and is left in place.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const PATTERNS = [
  /claude\.ai\/code/i,
  /generated (with|by) \[?claude code/i,
  /co-authored-by:\s*claude\b/i,
  /noreply@anthropic\.com/i,
  /\bclaude-session:/i,
];

const TOOL_BRANCH = /^(refs\/heads\/)?claude\//i;

export const isAttribution = (line) => PATTERNS.some((pattern) => pattern.test(line));
export const attributionLines = (text) => String(text ?? "").split(/\r?\n/).filter(isAttribution);

export function clean(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const kept = lines.filter((line) => !isAttribution(line));
  if (kept.length === lines.length) return text;
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

// --- commit-msg -------------------------------------------------------------------------------

function commitMsg(file) {
  const original = fs.readFileSync(file, "utf8");
  const cleaned = clean(original);
  if (cleaned !== original) {
    fs.writeFileSync(file, `${cleaned}\n`, "utf8");
    console.error("commit-msg: attribution lines removed from the commit message.");
  }
}

// --- command parsing --------------------------------------------------------------------------

const WRITE_COMMAND =
  /\bgh(\.exe)?["']?\s+((pr|issue|release)\s+(create|edit|merge|comment|review)|api)\b|\bgit(\.exe)?["']?(\s+-[cC]\s+\S+|\s+--?[\w-]+(=\S+)?)*\s+commit(\s|$)/i;
const FILE_ARGUMENT = /(?:--body-file|--file|-F)\s+(?:"([^"]+)"|'([^']+)'|([^\s"'|;&]+))|=@(?:"([^"]+)"|'([^']+)'|([^\s"'|;&]+))/g;

function referencedFiles(command, cwd) {
  const files = [];
  for (const match of command.matchAll(FILE_ARGUMENT)) {
    const value = match.slice(1).find(Boolean);
    if (!value || value === "-" || value.includes("=")) continue;
    const candidate = path.resolve(cwd, value);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) files.push(candidate);
  }
  return files;
}

const segments = (command) => command.split(/&&|\|\||[;|\n]/);
const tokens = (segment) => [...segment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const program = (token) => token.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();

function currentBranch(dir) {
  try {
    return execFileSync("git", ["-C", dir, "symbolic-ref", "--short", "-q", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function pushTargets(args, dir) {
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-d" || arg === "--delete") return [];
    if (["-o", "--push-option", "--repo", "--receive-pack", "--exec"].includes(arg)) i += 1;
    else if (!arg.startsWith("-")) positional.push(arg);
  }
  const refspecs = positional.slice(1);
  if (refspecs.length === 0) return [currentBranch(dir)];
  return refspecs.map((refspec) => {
    const spec = refspec.replace(/^\+/, "");
    const target = spec.includes(":") ? spec.split(":")[1] : spec;
    return target === "HEAD" || target === "" ? currentBranch(dir) : target;
  });
}

// Branch names this command would create on GitHub (pushes and pull request heads).
function remoteBranches(command, cwd) {
  let dir = cwd;
  const names = [];
  for (const segment of segments(command)) {
    const t = tokens(segment.trim());
    if (t.length === 0) continue;
    if (/^(cd|set-location|sl|pushd|push-location)$/i.test(t[0]) && t[1]) {
      dir = path.resolve(dir, t[1].replace(/^~/, os.homedir()));
      continue;
    }
    let i = t.findIndex((token) => program(token) === "git");
    if (i >= 0) {
      let gitDir = dir;
      for (i += 1; i < t.length && t[i].startsWith("-"); i += 1) {
        if (t[i] === "-C") gitDir = path.resolve(dir, t[(i += 1)] ?? ".");
        else if (t[i] === "-c") i += 1;
      }
      if (t[i] === "push") names.push(...pushTargets(t.slice(i + 1), gitDir));
      continue;
    }
    i = t.findIndex((token) => program(token) === "gh");
    if (i >= 0 && t[i + 1] === "pr" && t[i + 2] === "create") {
      const rest = t.slice(i + 3);
      const at = rest.findIndex((token) => token === "--head" || token === "-H");
      const inline = rest.find((token) => token.startsWith("--head="));
      const head = at >= 0 ? rest[at + 1] : inline ? inline.slice(7) : currentBranch(dir);
      names.push(String(head ?? "").replace(/^[^:]+:/, ""));
    }
  }
  return names;
}

function strings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => strings(item, out));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => strings(item, out));
  return out;
}

function block(lines) {
  console.error(lines.join("\n"));
  process.exit(2);
}

// --- Claude Code PreToolUse hook --------------------------------------------------------------

async function hook() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const event = JSON.parse(raw || "{}");
  const tool = event.tool_name ?? "";
  const input = event.tool_input ?? {};
  const cwd = event.cwd ?? process.cwd();
  let texts = [];
  let branches = [];

  if (/^(Bash|PowerShell)$/.test(tool)) {
    const command = String(input.command ?? "");
    branches = remoteBranches(command, cwd);
    if (WRITE_COMMAND.test(command)) {
      texts = [command, ...referencedFiles(command, cwd).map((file) => fs.readFileSync(file, "utf8"))];
    }
  } else if (/github/i.test(tool)) {
    texts = strings(input);
    if (/create_pull_request|create_branch|push_files|create_or_update_file/i.test(tool)) {
      branches = [input.head, input.branch].filter((value) => typeof value === "string");
    }
  } else {
    return;
  }

  const toolBranches = [...new Set(branches.filter((name) => TOOL_BRANCH.test(name)))];
  if (toolBranches.length > 0) {
    block([
      `Blocked: branches on GitHub take a Conventional Commits type prefix, not claude/ (${toolBranches.join(", ")}).`,
      "Push to a branch such as feat/<topic>, fix/<topic>, docs/<topic>, chore/<topic> or ci/<topic> and open the",
      "pull request from it; the local branch may keep its name. For example: git push -u origin HEAD:feat/<topic>,",
      "then create the pull request with head feat/<topic>. Name the branch explicitly on every later push.",
    ]);
  }

  const found = [...new Set(texts.flatMap(attributionLines).map((line) => line.trim()))];
  if (found.length > 0) {
    block([
      "Blocked: Hostplane commit messages, pull requests and issues carry no tool signature, session link or co-author trailer.",
      "Remove these lines and run the call again (the hidden claude-projects-attribution comment may stay):",
      ...found.map((line) => `  ${line.slice(0, 160)}`),
    ]);
  }
}

// --- entry ------------------------------------------------------------------------------------

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "commit-msg") commitMsg(process.argv[3]);
  else await hook();
}
