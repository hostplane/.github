// Attribution and branch name rules of the Hostplane repositories, applied by an agent hook (Claude Code, Codex), by
// git hooks and by a GitHub Actions workflow. The same file is kept in every repository
// (.claude/hooks/attribution-guard.mjs):
//   - commit messages, pull requests, issues, reviews and comments carry no tool signature, session
//     link or co-author trailer;
//   - branches on GitHub take a Conventional Commits type prefix (feat/, fix/, docs/, chore/, ci/),
//     never claude/ or codex/. A local branch may keep any name; only the pushed name and the pull request
//     head are checked.
//
// Usage:
//   node attribution-guard.mjs              PreToolUse hook (event JSON on stdin); exit code 2 blocks the call.
//   node attribution-guard.mjs commit-msg <file>
//                                           git commit-msg hook: removes attribution lines from the message.
//   node attribution-guard.mjs pre-push     git pre-push hook: stops a push to a claude/ or codex/ branch.
//   node attribution-guard.mjs actions      GitHub Actions step: removes attribution lines from the pull
//                                           request, issue, review or comment of the workflow event; a
//                                           scheduled or manual run scans the whole repository
//                                           (GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY,
//                                           GITHUB_API_URL, GITHUB_TOKEN).
// Only lines that are themselves a signature are removed; text that merely mentions one is kept. The
// hidden "claude-projects-attribution" comment is not visible on GitHub and is left in place.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Any mention of a tool signature, session link or co-author trailer. The hook blocks a call whose
// text contains one anywhere, since a command line carries its messages inline.
export const PATTERNS = [
  /claude\.ai\/code/i,
  /chatgpt\.com\/codex\//i,
  /generated (with|by) \[?(claude code|codex)\b/i,
  /co-authored-by:\s*(claude|codex)\b/i,
  /noreply@(anthropic|openai)\.com/i,
  /\bclaude-session:/i,
];

// Lines that a tool writes as its signature: the footer of a pull request, review or comment, a
// session link on a line of its own, the "Requested by" line of Claude Projects and the commit
// trailers. They are matched from the start of the line, after quote, emphasis and emoji marks.
export const SIGNATURES = [
  /^generated (with|by) \[?(claude code|codex)\b/i,
  /^co-authored-by:.*(\b(claude|codex)\b|noreply@(anthropic|openai)\.com)/i,
  /^<?https?:\/\/chatgpt\.com\/codex\/\S*?>?$/i,
  /^claude-session:/i,
  /^requested by\b.*claude\.ai\//i,
  /^<?https?:\/\/claude\.ai\/code\S*?>?$/i,
  /^\[[^\]]*\]\(https?:\/\/claude\.ai\/code[^)]*\)$/i,
];
const SIGNATURE_LEAD = /^[\s>*_~]*(?:\p{Extended_Pictographic}\uFE0F?[\s*_~]*)?/u;
const SIGNATURE_TAIL = /[\s*_~]*$/;

const TOOL_BRANCH = /^(refs\/heads\/)?(claude|codex)\//i;
// Hidden comment that Claude Projects writes at the top of a pull request description.
const PROJECT_MARKER = /<!--\s*claude-projects-attribution:/;
// Markdown horizontal rule; a signature is set off from the text by one.
const RULE = /^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/;

export const isAttribution = (line) => PATTERNS.some((pattern) => pattern.test(line));
export const attributionLines = (text) => String(text ?? "").split(/\r?\n/).filter(isAttribution);
export const isSignature = (line) => {
  const text = String(line).replace(SIGNATURE_LEAD, "").replace(SIGNATURE_TAIL, "");
  return SIGNATURES.some((pattern) => pattern.test(text));
};
export const signatureLines = (text) => String(text ?? "").split(/\r?\n/).filter(isSignature);

// Removes signature lines, and the horizontal rules they leave at the end of the text; a text
// signed more than once before cleanup ends with several. The rules are also removed from
// descriptions that carry the Claude Projects marker and were cleaned before.
export function clean(text) {
  const original = String(text ?? "");
  const lines = original.split(/\r?\n/);
  const kept = lines.filter((line) => !isSignature(line));
  const removed = kept.length < lines.length;
  const signed = removed || PROJECT_MARKER.test(original);
  let end = kept.length;
  let rules = 0;
  for (;;) {
    while (end > 0 && kept[end - 1].trim() === "") end -= 1;
    if (!signed || end === 0 || !RULE.test(kept[end - 1])) break;
    end -= 1;
    rules += 1;
  }
  if (!removed && rules === 0) return text;
  return kept
    .slice(0, end)
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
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

function blockToolBranches(names) {
  block([
    `Blocked: branches on GitHub take a Conventional Commits type prefix, not claude/ or codex/ (${names.join(", ")}).`,
    "Push to a branch such as feat/<topic>, fix/<topic>, docs/<topic>, chore/<topic> or ci/<topic> and open the",
    "pull request from it; the local branch may keep its name. For example: git push -u origin HEAD:feat/<topic>,",
    "then create the pull request with head feat/<topic>. Name the branch explicitly on every later push.",
  ]);
}

const readStdin = async () => {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
};

// --- pre-push ---------------------------------------------------------------------------------

// git passes one line per ref: <local ref> <local object> <remote ref> <remote object>. A deletion
// (local object of zeros) removes a branch and passes.
async function prePush() {
  const names = (await readStdin())
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([, local, remote]) => remote && !/^0+$/.test(local))
    .map(([, , remote]) => remote.replace(/^refs\/heads\//, ""))
    .filter((name) => TOOL_BRANCH.test(name));
  if (names.length > 0) blockToolBranches([...new Set(names)]);
}

// --- GitHub Actions ---------------------------------------------------------------------------

// The item of the workflow event: its REST endpoint, the method that updates it and its text fields.
function eventItem(name, payload) {
  const repo = `repos/${payload.repository.full_name}`;
  switch (name) {
    case "pull_request":
    case "pull_request_target":
      return { endpoint: `${repo}/pulls/${payload.pull_request.number}`, method: "PATCH", fields: ["title", "body"] };
    case "issues":
      return { endpoint: `${repo}/issues/${payload.issue.number}`, method: "PATCH", fields: ["title", "body"] };
    case "issue_comment":
      return { endpoint: `${repo}/issues/comments/${payload.comment.id}`, method: "PATCH", fields: ["body"] };
    case "pull_request_review":
      return {
        endpoint: `${repo}/pulls/${payload.pull_request.number}/reviews/${payload.review.id}`,
        method: "PUT",
        fields: ["body"],
      };
    case "pull_request_review_comment":
      return { endpoint: `${repo}/pulls/comments/${payload.comment.id}`, method: "PATCH", fields: ["body"] };
    default:
      return null;
  }
}

async function github(method, endpoint, body) {
  const response = await fetch(`${process.env.GITHUB_API_URL}/${endpoint}`, {
    method,
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
    body: body && JSON.stringify(body),
  });
  // The item may be deleted before the job runs; there is nothing left to clean then.
  if (method === "GET" && response.status === 404) return null;
  if (!response.ok) throw new Error(`${method} ${endpoint}: HTTP ${response.status} ${await response.text()}`);
  return response.json();
}

// The item is read again instead of taken from the event, so that a later edit is never overwritten.
async function actions() {
  const name = process.env.GITHUB_EVENT_NAME;
  if (name === "schedule" || name === "workflow_dispatch") {
    await scan();
    return;
  }
  const payload = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const item = eventItem(name, payload);
  if (!item) return;
  const current = await github("GET", item.endpoint);
  if (!current) {
    console.log(`${item.endpoint}: no longer exists.`);
    return;
  }
  if (!(await cleanItem(item, current))) console.log(`${item.endpoint}: no attribution lines.`);
}

// Scheduled or manual run: scans every pull request, issue and comment of the repository. It reaches
// what the event runs cannot: a pull request merged before the workflow was added and edited later
// (its own version of the repository has no workflow to run) and an item changed while the runner was
// unavailable. Review bodies cannot be listed per repository and are left to the event runs.
async function scan() {
  const repo = `repos/${process.env.GITHUB_REPOSITORY}`;
  const sources = [
    [`${repo}/issues?state=all&`, (item) => `${repo}/${item.pull_request ? "pulls" : "issues"}/${item.number}`, ["title", "body"]],
    [`${repo}/issues/comments?`, (comment) => `${repo}/issues/comments/${comment.id}`, ["body"]],
    [`${repo}/pulls/comments?`, (comment) => `${repo}/pulls/comments/${comment.id}`, ["body"]],
  ];
  let scanned = 0;
  let cleaned = 0;
  for (const [list, endpoint, fields] of sources) {
    for (let page = 1; ; page += 1) {
      const items = await github("GET", `${list}per_page=100&page=${page}`);
      for (const item of items) {
        scanned += 1;
        if (await cleanItem({ endpoint: endpoint(item), method: "PATCH", fields }, item)) cleaned += 1;
      }
      if (items.length < 100) break;
    }
  }
  console.log(`${scanned} item(s) scanned, ${cleaned} cleaned.`);
}

// Writes the cleaned fields of an item and reports the removed lines; returns whether it changed.
async function cleanItem(item, current) {
  const changes = {};
  for (const field of item.fields) {
    if (current[field] == null) continue;
    const cleaned = clean(current[field]);
    if (cleaned !== current[field]) changes[field] = cleaned;
  }
  if (Object.keys(changes).length === 0) return false;
  await github(item.method, item.endpoint, changes);
  console.log(`${item.endpoint}: attribution lines removed from ${Object.keys(changes).join(" and ")}.`);
  for (const field of Object.keys(changes)) {
    for (const line of signatureLines(current[field])) console.log(`  ${field}: ${line.trim().slice(0, 160)}`);
  }
  return true;
}

// --- PreToolUse hook (Claude Code, Codex) -----------------------------------------------------

async function hook() {
  const event = JSON.parse((await readStdin()) || "{}");
  const tool = event.tool_name ?? "";
  const input = event.tool_input ?? {};
  const cwd = event.cwd ?? process.cwd();
  let texts = [];
  let branches = [];

  if (/^(Bash|PowerShell)$/.test(tool)) {
    const command = Array.isArray(input.command) ? input.command.join(" ") : String(input.command ?? "");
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
  if (toolBranches.length > 0) blockToolBranches(toolBranches);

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
  const [mode, file] = process.argv.slice(2);
  if (mode === "commit-msg") commitMsg(file);
  else if (mode === "pre-push") await prePush();
  else if (mode === "actions") await actions();
  else await hook();
}
