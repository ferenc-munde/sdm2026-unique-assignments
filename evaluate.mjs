#!/usr/bin/env node
// Automatic evaluator for the SDM 2026 Harness Engineering assignment (see README.md).
//
//   node evaluate.mjs --repo owner/name [--url https://game/] [--quality 0-10] [--deadline 2026-12-01T23:59:59+01:00]
//   node evaluate.mjs --submissions submissions.json [--deadline ...] [--json] > report.md
//
// Final score = 70% of the automatic checks (0-100) + 30% game quality, which the instructor
// gives (0-10) as "quality" in submissions.json or with --quality. Without it the grade is pending.
// Requirements: below the minimum volume (issues, merged PRs) the grade is at most 2, whatever the
// score. The report also flags commits not authored by the repository owner.
//
// Needs Node 18+ and the GitHub CLI (gh), logged in (`gh auth login`; for the Project check the
// token needs the read:project scope: `gh auth refresh -s read:project`). No npm packages.
// It reads the repository through the GitHub API and the game URL over HTTP. It NEVER runs the
// student's code: tests count through the student's CI results.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---- scoring (pure: data in, report out) -------------------------------------------------

const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([\w./-]+\))?!?: \S/;
const BRANCH = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore)\/\d+-[\w.-]+$/;
const CLOSES = /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#\d+/i;
const REFS = /(^|\n)\s*(refs|closes|fixes|resolves)\s+#\d+/i;
const CO_AUTHOR = /^co-authored-by:/im;
const CHECKLIST = /^\s*[-*] \[[ xX]\]/m;
const MIN_ISSUES = 100;
const MIN_MERGED_PRS = 60;
const CAP_BELOW_MINIMUM = 2; // highest grade when a minimum is not met
const MIN_OWN_COMMITS = 0.9; // share of non-merge commits the repository owner must author
const QUICK_MERGE_MINUTES = 3; // merged sooner than this after the last commit: no time for a review
const MAX_MERGES_PER_HOUR = 10;
const REQUIRED_STATUSES = ["Backlog", "Ready to development", "In progress", "QA", "Accepted", "Done"];
const SECURITY_TOOLS = /\b(npm audit|pnpm audit|yarn audit|audit-ci|codeql|gitleaks|trufflehog|semgrep|dependency-review|osv-scanner|snyk|trivy|bandit|pip-audit|grype|zizmor)\b/gi;
const MULTIPLAYER_LIBS = [
  "colyseus", "@colyseus/sdk", "colyseus.js", "socket.io", "socket.io-client", "ws", "peerjs",
  "partykit", "partysocket", "@geckos.io/server", "@geckos.io/client", "boardgame.io", "@heroiclabs/nakama-js",
  "@supabase/supabase-js", "firebase", "ably", "pusher-js", "uWebSockets.js", "@liveblocks/client", "yjs",
];
const REQUIRED_SECTIONS = [
  ["Repository layout", /^#+\s.*(layout|structure)/im],
  ["Commands", /^#+\s.*command/im],
  ["Workflow", /^#+\s.*workflow/im],
  ["Definition of done", /^#+\s.*(definition of done|done)/im],
  ["Testing", /^#+\s.*test/im],
];

const pct = (part, all) => (all > 0 ? part / all : 0);
const nonEmptyLines = (text) => (text ?? "").split("\n").filter((l) => l.trim()).length;

/** One graded check. `got` is clamped to [0, max]. */
function check(area, id, title, max, got, detail) {
  return { area, id, title, max, got: Math.max(0, Math.min(max, got)), detail };
}

/**
 * @param {object} d  collected data: files (path -> text|null), tree (paths), workflows, runs, rules,
 *                    issues, pulls, commits, projects, live
 * @param {{deadline?: string}} opts
 */
export function score(d, opts = {}) {
  const before = (iso) => !opts.deadline || !iso || Date.parse(iso) <= Date.parse(opts.deadline);
  const file = (p) => d.files[p] ?? null;
  const tree = d.tree ?? [];
  const checks = [];

  // ---- Harness (50) ----
  const claude = file("CLAUDE.md");
  const sections = REQUIRED_SECTIONS.filter(([, re]) => re.test(claude ?? ""));
  const missingSections = REQUIRED_SECTIONS.filter(([, re]) => !re.test(claude ?? "")).map(([n]) => n);
  checks.push(check("Harness", "H1", "CLAUDE.md with the required sections", 7,
    (claude ? 1 : 0) + sections.length + (nonEmptyLines(claude) >= 40 ? 1 : 0),
    !claude ? "CLAUDE.md missing" : `${sections.length}/5 sections${missingSections.length ? `, missing: ${missingSections.join(", ")}` : ""}; ${nonEmptyLines(claude)} non-empty lines (40 needed for the last point)`));

  const agents = file("AGENTS.md");
  checks.push(check("Harness", "H2", "AGENTS.md points to CLAUDE.md", 2,
    agents && /CLAUDE\.md/.test(agents) ? 2 : agents ? 1 : 0,
    !agents ? "AGENTS.md missing" : /CLAUDE\.md/.test(agents) ? "ok" : "AGENTS.md does not mention CLAUDE.md"));

  const scripts = d.rootScripts ?? {};
  const has = (s) => typeof scripts[s] === "string" && scripts[s].trim() !== "";
  checks.push(check("Harness", "H3", "dev, test and check scripts", 4,
    (has("dev") ? 1 : 0) + (has("test") ? 1 : 0) + (has("check") ? 2 : 0),
    `found: ${["dev", "test", "check"].filter(has).join(", ") || "none"} (in ${d.rootScriptsFrom ?? "no package.json"})`));

  const prWorkflows = (d.workflows ?? []).filter((w) => /(^|\n)\s*(on:.*pull_request|pull_request\s*:|- pull_request)/m.test(w.text) || /on:\s*\[[^\]]*pull_request/.test(w.text));
  checks.push(check("Harness", "H4", "CI workflow runs on pull requests", 4,
    prWorkflows.length ? 4 : (d.workflows ?? []).length ? 1 : 0,
    prWorkflows.length ? `on PRs: ${prWorkflows.map((w) => w.path).join(", ")}` : (d.workflows ?? []).length ? "workflows exist but none runs on pull_request" : "no workflow in .github/workflows"));

  const runs = (d.runs ?? []).filter((r) => r.status === "completed" && before(r.created_at));
  const last = runs[0];
  checks.push(check("Harness", "H4b", "latest CI run on the default branch is green", 3,
    last?.conclusion === "success" ? 3 : 0,
    last ? `${last.name}: ${last.conclusion} (${last.created_at})` : "no completed run on the default branch"));

  const ruleTypes = new Set((d.rules ?? []).map((r) => r.type));
  const prRule = ruleTypes.has("pull_request") || d.branchProtection?.pr;
  const statusRule = ruleTypes.has("required_status_checks") || d.branchProtection?.status;
  checks.push(check("Harness", "H5", "main is protected: PRs only, CI required", 5,
    (prRule ? 3 : d.branchProtected ? 1 : 0) + (statusRule ? 2 : 0),
    `pull request rule: ${prRule ? "yes" : "no"}; required status checks: ${statusRule ? "yes" : "no"}${!prRule && d.branchProtected ? " (branch is protected, rules not readable)" : ""}`));

  const issueTemplates = tree.filter((p) => /^\.github\/ISSUE_TEMPLATE\/.+\.(md|ya?ml)$/i.test(p) && !/config\.ya?ml$/i.test(p));
  const prTemplate = tree.find((p) => /^(\.github\/|docs\/)?pull_request_template\.md$/i.test(p) || /^\.github\/PULL_REQUEST_TEMPLATE\/.+\.md$/i.test(p));
  checks.push(check("Harness", "H6", "issue and pull request templates", 3,
    (issueTemplates.length ? 2 : 0) + (prTemplate ? 1 : 0),
    `issue templates: ${issueTemplates.length}; PR template: ${prTemplate ?? "none"}`));

  const skills = tree.filter((p) => /^\.claude\/skills\/[^/]+\/SKILL\.md$/i.test(p) || /^\.claude\/commands\/[^/]+\.md$/i.test(p) || /^\.agents?\/(skills|commands)\/.+\.md$/i.test(p));
  checks.push(check("Harness", "H7", "at least two agent skills or commands", 5,
    skills.length >= 2 ? 5 : skills.length === 1 ? 2 : 0,
    skills.length ? skills.join(", ") : "none in .claude/skills/*/SKILL.md or .claude/commands/*.md"));

  const guardrails = [];
  if (tree.some((p) => /^(\.githooks|\.husky)\/(commit-msg|pre-commit|pre-push)$/.test(p))) guardrails.push("git hook");
  if ((d.workflows ?? []).some((w) => /commitlint|conventional|commit-?msg|Refs #/i.test(w.text))) guardrails.push("commit check in CI");
  if (/"hooks"\s*:/.test(file(".claude/settings.json") ?? "")) guardrails.push("agent hook in .claude/settings.json");
  if (tree.some((p) => /^commitlint\.config\.|^\.commitlintrc/.test(p))) guardrails.push("commitlint config");
  checks.push(check("Harness", "H8", "an automatic guardrail", 4,
    guardrails.length ? 4 : 0, guardrails.length ? guardrails.join(", ") : "no git hook, commit check, commitlint config or agent hook found"));

  const evalDirs = [...new Set(tree.filter((p) => /^evals\/[^/]+\/task\.md$/i.test(p)).map((p) => p.split("/")[1]))];
  const evalsWithCheck = evalDirs.filter((dir) => tree.some((p) => new RegExp(`^evals/${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/check\\.(mjs|js|ts|sh|py)$`, "i").test(p)));
  checks.push(check("Harness", "H9", "at least three agent evals with a check", 5,
    [0, 1, 3, 5][Math.min(3, evalsWithCheck.length)],
    `${evalDirs.length} task(s), ${evalsWithCheck.length} with a check script${evalsWithCheck.length ? `: ${evalsWithCheck.join(", ")}` : ""}`));

  const harness = file("HARNESS.md");
  const links = (harness ?? "").match(/https:\/\/github\.com\/[^\s)]+\/(pull\/\d+|actions\/runs\/\d+)/g) ?? [];
  checks.push(check("Harness", "H10", "HARNESS.md report with links to real catches", 4,
    (harness ? 1 : 0) + (nonEmptyLines(harness) >= 40 ? 1 : 0) + (new Set(links).size >= 2 ? 2 : 0),
    !harness ? "HARNESS.md missing" : `${nonEmptyLines(harness)} non-empty lines; ${new Set(links).size} link(s) to PRs or CI runs`));

  const securityTools = [...new Set((prWorkflows.map((w) => w.text).join("\n").match(SECURITY_TOOLS) ?? []).map((t) => t.toLowerCase().replace(/\s+/g, " ")))];
  checks.push(check("Harness", "H11", "security check on every pull request", 4,
    (securityTools.length ? 3 : 0) + (securityTools.length >= 2 ? 1 : 0),
    securityTools.length ? `in PR workflows: ${securityTools.join(", ")}` : "no dependency audit, secret scan or code scan in a workflow that runs on pull requests"));

  // ---- Way of working (30) ----
  const issues = (d.issues ?? []).filter((i) => !i.pull_request && before(i.created_at));
  const goodIssues = issues.filter((i) => (i.labels ?? []).length > 0 && CHECKLIST.test(i.body ?? ""));
  const issueShare = pct(goodIssues.length, issues.length);
  checks.push(check("Way of working", "W1", `${MIN_ISSUES}+ issues, with a label and a "Done when" checklist`, 5,
    (issues.length >= MIN_ISSUES ? 1 : 0) + (issueShare >= 0.8 ? 4 : issueShare >= 0.5 ? 2 : 0),
    `${issues.length} issues; ${goodIssues.length} (${Math.round(issueShare * 100)}%) with a label and a checklist`));

  const merged = (d.pulls ?? []).filter((p) => p.merged_at && before(p.merged_at));
  const closing = merged.filter((p) => CLOSES.test(p.body ?? ""));
  const closeShare = pct(closing.length, merged.length);
  checks.push(check("Way of working", "W2", `${MIN_MERGED_PRS}+ merged pull requests that close an issue`, 4,
    (merged.length >= MIN_MERGED_PRS ? 1 : 0) + (closeShare >= 0.8 ? 3 : closeShare >= 0.5 ? 1 : 0),
    `${merged.length} merged PRs; ${closing.length} (${Math.round(closeShare * 100)}%) with "Closes #N"`));

  const named = merged.filter((p) => BRANCH.test(p.head?.ref ?? ""));
  const nameShare = pct(named.length, merged.length);
  checks.push(check("Way of working", "W3", "branch names <type>/<issue>-<description>", 3,
    nameShare >= 0.8 ? 3 : nameShare >= 0.5 ? 1 : 0,
    `${named.length} of ${merged.length} merged PRs (${Math.round(nameShare * 100)}%)`));

  const commits = (d.commits ?? []).filter((c) => (c.parents ?? []).length < 2 && before(c.commit?.committer?.date));
  const msg = (c) => c.commit?.message ?? "";
  const conventional = commits.filter((c) => CONVENTIONAL.test(msg(c).split("\n")[0]));
  const referencing = commits.filter((c) => REFS.test(msg(c)));
  const convShare = pct(conventional.length, commits.length);
  const refShare = pct(referencing.length, commits.length);
  checks.push(check("Way of working", "W4", "Conventional Commits with an issue reference", 5,
    (convShare >= 0.8 ? 3 : convShare >= 0.5 ? 1 : 0) + (refShare >= 0.6 ? 2 : refShare >= 0.3 ? 1 : 0),
    `${commits.length} commits on the default branch: ${Math.round(convShare * 100)}% conventional, ${Math.round(refShare * 100)}% reference an issue`));

  const coAuthored = commits.filter((c) => CO_AUTHOR.test(msg(c)));
  const aiShare = pct(coAuthored.length, commits.length);
  checks.push(check("Way of working", "W5", "AI co-authored commits", 1,
    aiShare >= 0.5 ? 1 : 0,
    `${coAuthored.length} of ${commits.length} commits (${Math.round(aiShare * 100)}%) have a Co-Authored-By trailer`));

  const issueNumbers = new Set(issues.map((i) => i.number));
  let best = null;
  for (const p of d.projects ?? []) {
    const onBoard = p.items.filter((it) => it.issue != null && issueNumbers.has(it.issue)).length;
    const used = new Set(p.items.map((it) => it.status).filter(Boolean));
    const options = (p.statusOptions ?? []).map((o) => o.toLowerCase());
    const missing = REQUIRED_STATUSES.filter((st) => !options.includes(st.toLowerCase()));
    if (!best || onBoard > best.onBoard) best = { title: p.title, onBoard, used: used.size, missing };
  }
  const boardShare = best ? pct(best.onBoard, issues.length) : 0;
  const humanGate = /\bQA\b/.test(claude ?? "") && /\bAccepted\b/.test(claude ?? "");
  checks.push(check("Way of working", "W6", "GitHub Project: issues, the required statuses, the human QA gate", 6,
    (boardShare >= 0.8 ? 3 : boardShare >= 0.5 ? 1 : 0) + (best && best.missing.length === 0 ? 1 : 0) + (best && best.used >= 3 ? 1 : 0) + (humanGate ? 1 : 0),
    d.projectsError ? `could not read Projects: ${d.projectsError}` :
      best ? `"${best.title}": ${best.onBoard} of ${issues.length} issues (${Math.round(boardShare * 100)}%); ${best.missing.length ? `missing statuses: ${best.missing.join(", ")}` : "all required statuses"}; ${best.used} statuses in use; CLAUDE.md QA/Accepted rule: ${humanGate ? "yes" : "no"}` : "no Project linked to the repository"));

  const days = new Set(commits.map((c) => (c.commit?.author?.date ?? "").slice(0, 10)).filter(Boolean));
  checks.push(check("Way of working", "W7", "commits on three or more days", 3,
    days.size >= 3 ? 3 : days.size === 2 ? 1 : 0, `${days.size} day(s): ${[...days].sort().join(", ")}`));

  // W8: the human review before a merge leaves a trace: a review or comment, time to look, no batch merges
  const reviewed = merged.filter((p) => p.humanReview === true);
  const reviewKnown = merged.filter((p) => typeof p.humanReview === "boolean");
  const reviewShare = pct(reviewed.length, reviewKnown.length);
  const timed = merged.filter((p) => p.lastCommitAt);
  const quick = timed.filter((p) => Date.parse(p.merged_at) - Date.parse(p.lastCommitAt) < QUICK_MERGE_MINUTES * 60000);
  const quickShare = pct(quick.length, timed.length);
  const perHour = new Map();
  for (const p of merged) { const h = Math.floor(Date.parse(p.merged_at) / 3600000); perHour.set(h, (perHour.get(h) ?? 0) + 1); }
  const busiest = [...perHour.entries()].sort((a, b) => b[1] - a[1])[0];
  const batchHours = [...perHour.values()].filter((n) => n > MAX_MERGES_PER_HOUR).length;
  const reviewDataRead = reviewKnown.length > 0 || timed.length > 0;
  checks.push(check("Way of working", "W8", "a human review before every merge", 3,
    !reviewDataRead ? 0 : (reviewShare >= 0.8 ? 1 : 0) + (timed.length && quickShare <= 0.1 ? 1 : 0) + (merged.length && batchHours === 0 ? 1 : 0),
    !reviewDataRead ? "review data not read" :
      `${reviewed.length} of ${reviewKnown.length} merged PRs (${Math.round(reviewShare * 100)}%) have a human review or comment; ` +
      `${quick.length} merged within ${QUICK_MERGE_MINUTES} minutes of their last commit` +
      `${quick.length ? ` (${quick.slice(0, 8).map((p) => `#${p.number}`).join(", ")}${quick.length > 8 ? ", …" : ""})` : ""}; ` +
      `busiest hour: ${busiest ? `${busiest[1]} merges at ${new Date(busiest[0] * 3600000).toISOString().slice(0, 13)}:00Z` : "–"}` +
      `${batchHours ? ` (${batchHours} hour(s) with more than ${MAX_MERGES_PER_HOUR})` : ""}`));

  // ---- Game (20) ----
  const live = d.live ?? {};
  checks.push(check("Game", "G1", "the game is online and /health answers", 7,
    (live.pageOk ? 3 : 0) + (live.healthOk ? 4 : 0),
    !live.url ? "no game URL (pass --url or put a \"Play\" link in the README)" : `${live.url}: page ${live.pageStatus ?? "no answer"}, /health ${live.healthStatus ?? "no answer"}`));

  const readme = file("README.md") ?? "";
  const howTo = /^#+\s.*how to play/im.test(readme);
  checks.push(check("Game", "G2", "README: how to play, players, controls", 3,
    (howTo ? 1 : 0) + (/\bplayers?\b/i.test(readme) ? 1 : 0) + (/\b(controls?|keys?|keyboard|mouse|WASD|arrow)\b/i.test(readme) ? 1 : 0),
    `"How to play" heading: ${howTo ? "yes" : "no"}`));

  const deps = d.allDependencies ?? [];
  const mp = MULTIPLAYER_LIBS.filter((lib) => deps.includes(lib));
  checks.push(check("Game", "G3", "a real-time multiplayer library", 3,
    mp.length ? 3 : 0, mp.length ? mp.join(", ") : "none of the known libraries in any package.json (instructor checks other stacks by hand)"));

  const tests = tree.filter((p) => !/node_modules\//.test(p) && !/^evals\//.test(p) && (/\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /(^|\/)tests?\/.+\.[cm]?[jt]sx?$/.test(p) || /(^|\/)test_.+\.py$/.test(p)));
  checks.push(check("Game", "G4", "test files for the game rules", 3,
    tests.length >= 3 ? 3 : tests.length >= 1 ? 1 : 0, `${tests.length} test file(s)`));

  const botFiles = tree.filter((p) => !/node_modules\//.test(p) && /(^|[\/_.-])bots?([\/_.-]|$)/i.test(p));
  const botsInReadme = /\bbots?\b/i.test(readme);
  checks.push(check("Game", "G5", "bots can fill empty seats", 4,
    (botsInReadme ? 2 : 0) + (botFiles.length ? 2 : 0),
    `README mentions bots: ${botsInReadme ? "yes" : "no"}; bot source files: ${botFiles.length ? botFiles.slice(0, 3).join(", ") : "none"}`));

  const total = checks.reduce((s, c) => s + c.got, 0);
  const max = checks.reduce((s, c) => s + c.max, 0);

  // ---- requirements: not points, but limits on the grade and flags for the instructor ----
  const owner = (d.owner ?? "").toLowerCase();
  const authorKnown = commits.filter((c) => c.author?.login || c.commit?.author?.email);
  const ownCommits = authorKnown.filter((c) => (c.author?.login ?? "").toLowerCase() === owner);
  const ownShare = pct(ownCommits.length, authorKnown.length);
  const others = [...new Set(authorKnown.filter((c) => !ownCommits.includes(c)).map((c) => c.author?.login ?? `${c.commit?.author?.name} <${c.commit?.author?.email}>`))];
  const requirements = [
    { id: "R1", title: `at least ${MIN_ISSUES} issues`, met: issues.length >= MIN_ISSUES, capsGradeAt: CAP_BELOW_MINIMUM, detail: `${issues.length} issues` },
    { id: "R2", title: `at least ${MIN_MERGED_PRS} merged pull requests`, met: merged.length >= MIN_MERGED_PRS, capsGradeAt: CAP_BELOW_MINIMUM, detail: `${merged.length} merged PRs` },
    { id: "R3", title: `at least ${Math.round(MIN_OWN_COMMITS * 100)}% of the commits authored by the repository owner`, met: !owner || !authorKnown.length || ownShare >= MIN_OWN_COMMITS, capsGradeAt: null,
      detail: !owner ? "owner unknown" : `${ownCommits.length} of ${authorKnown.length} non-merge commits (${Math.round(ownShare * 100)}%) by ${d.owner}${others.length ? `; others: ${others.slice(0, 5).join(", ")}` : ""}` },
  ];
  return { total, max, checks, requirements };
}

/** The lowest grade cap among the requirements that are not met, or null. */
export function gradeCap(report) {
  const caps = (report.requirements ?? []).filter((r) => !r.met && r.capsGradeAt).map((r) => r.capsGradeAt);
  return caps.length ? Math.min(...caps) : null;
}

/** Final grade from points out of 100. */
export const gradeOf = (points) => (points >= 85 ? 5 : points >= 70 ? 4 : points >= 55 ? 3 : points >= 40 ? 2 : 1);

/** Weights: the automatic checks give 70% of the final score, the instructor's game quality 30%. */
export const AUTO_WEIGHT = 0.7;
export const QUALITY_WEIGHT = 0.3;

/**
 * Combines the automatic score (0-100) with the game quality the instructor gives (0-10).
 * Without a quality score the result is pending, with the range of grades still possible.
 */
export function finalScore(report, quality) {
  const auto = Math.round(report.total * AUTO_WEIGHT * 10) / 10;
  const cap = gradeCap(report);
  const capped = (g) => (cap === null ? g : Math.min(g, cap));
  if (quality === undefined || quality === null || quality === "") {
    const min = Math.round(auto);
    const max = Math.round(auto + QUALITY_WEIGHT * 100);
    return { auto, quality: null, final: null, grade: null, gradeRange: [capped(gradeOf(min)), capped(gradeOf(max))], cap };
  }
  const q = Number(quality);
  if (!Number.isFinite(q) || q < 0 || q > 10) throw new Error(`game quality must be a number from 0 to 10, got ${quality}`);
  const final = Math.round(auto + q * QUALITY_WEIGHT * 10);
  return { auto, quality: q, final, grade: capped(gradeOf(final)), gradeRange: null, cap };
}

// ---- output ------------------------------------------------------------------------------

const GRADE_WORDS = { 5: "excellent", 4: "good", 3: "satisfactory", 2: "pass", 1: "fail" };

export function toMarkdown(results, opts = {}) {
  const lines = ["# Harness Engineering assignment – automatic evaluation", ""];
  if (opts.deadline) lines.push(`Deadline: ${opts.deadline}. Work after the deadline is not counted.`, "");
  lines.push("| Student | Repository | Automatic checks | Game quality (instructor) | Final score | Grade proposal |", "|---|---|---|---|---|---|");
  for (const r of results) {
    if (r.error) {
      lines.push(`| ${r.name ?? "–"} | ${r.repo} | – | – | – | error: ${r.error} |`);
      continue;
    }
    const f = r.final;
    const capNote = f.cap === null ? "" : ` – at most ${f.cap}: a minimum is not met`;
    lines.push(`| ${r.name ?? "–"} | [${r.repo}](https://github.com/${r.repo}) | ${r.report.total}/100 → ${f.auto}/70 | ${f.quality === null ? "pending" : `${f.quality}/10 → ${Math.round(f.quality * 3 * 10) / 10}/30`} | ${f.final === null ? "–" : `${f.final}/100`} | ${f.grade === null ? `pending (${f.gradeRange[0]}–${f.gradeRange[1]})` : `**${f.grade}** (${GRADE_WORDS[f.grade]})`}${capNote} |`);
  }
  lines.push("", `Final score = 70% automatic checks + 30% game quality (0–10, given by the instructor). Grades: 85+ → 5, 70+ → 4, 55+ → 3, 40+ → 2. Below the minimum volume the grade is at most ${CAP_BELOW_MINIMUM}. A proposal: the instructor reviews each report.`, "");
  for (const r of results) {
    if (r.error) continue;
    lines.push(`## ${r.name ?? r.repo} – automatic ${r.report.total}/100, final ${r.final.final === null ? "pending game quality" : `${r.final.final}/100, grade ${r.final.grade}`}`, "");
    const reqs = r.report.requirements ?? [];
    lines.push("### Requirements", "", "| | Requirement | Details |", "|---|---|---|");
    for (const q of reqs) {
      lines.push(`| ${q.met ? "✅" : "❌"} ${q.id} | ${q.title} | ${String(q.detail).replace(/\|/g, "\\|")}${q.met ? "" : q.capsGradeAt ? ` — **not met: grade at most ${q.capsGradeAt}**` : " — **not met: the instructor asks the student**"} |`);
    }
    lines.push("", "### Checks", "");
    lines.push("| | Check | Points | Details |", "|---|---|---|---|");
    for (const c of r.report.checks) {
      lines.push(`| ${c.got === c.max ? "✅" : c.got > 0 ? "🟡" : "❌"} ${c.id} | ${c.title} | ${c.got}/${c.max} | ${String(c.detail).replace(/\|/g, "\\|")} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// ---- data collection (GitHub CLI + HTTP) -------------------------------------------------

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
const api = (path) => JSON.parse(gh(["api", "-H", "Accept: application/vnd.github+json", path]));
function apiOrNull(path) {
  try { return api(path); } catch { return null; }
}
function apiAll(path, limit = 1000) {
  const all = [];
  for (let page = 1; all.length < limit; page++) {
    const batch = api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const items = Array.isArray(batch) ? batch : batch.workflow_runs ?? [];
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}
function readFile(repo, path, ref) {
  const f = apiOrNull(`repos/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}?ref=${encodeURIComponent(ref)}`);
  return f && f.content ? Buffer.from(f.content, "base64").toString("utf8") : null;
}

async function httpStatus(url) {
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(15000) });
    return res.status;
  } catch {
    return null;
  }
}

function graphql(query, vars) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v !== null && v !== undefined) args.push("-F", `${k}=${v}`);
  return JSON.parse(gh(args));
}

function readProjects(repo) {
  const [owner, name] = repo.split("/");
  const list = graphql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){projectsV2(first:10){nodes{id title field(name:"Status"){... on ProjectV2SingleSelectField{options{name}}}}}}}`, { owner, name });
  const itemsQuery = `query($id:ID!,$after:String){node(id:$id){... on ProjectV2{items(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{content{... on Issue{number repository{nameWithOwner}}} fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}`;
  return (list.data?.repository?.projectsV2?.nodes ?? []).map((p) => {
    const items = [];
    let after = null;
    for (let page = 0; page < 20; page++) {
      const res = graphql(itemsQuery, { id: p.id, after });
      const conn = res.data?.node?.items;
      for (const it of conn?.nodes ?? []) {
        const sameRepo = !it.content?.repository || it.content.repository.nameWithOwner.toLowerCase() === repo.toLowerCase();
        items.push({ issue: sameRepo ? it.content?.number ?? null : null, status: it.fieldValueByName?.name ?? null });
      }
      if (!conn?.pageInfo?.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    return { title: p.title, statusOptions: (p.field?.options ?? []).map((o) => o.name), items };
  });
}

export async function collect(repo, url) {
  const info = api(`repos/${repo}`);
  const ref = info.default_branch;
  const tree = (apiOrNull(`repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`)?.tree ?? [])
    .filter((t) => t.type === "blob").map((t) => t.path);
  const files = {};
  for (const p of ["CLAUDE.md", "AGENTS.md", "HARNESS.md", "README.md", ".claude/settings.json"]) {
    files[p] = tree.includes(p) ? readFile(repo, p, ref) : null;
  }
  const packageFiles = tree.filter((p) => /(^|\/)package\.json$/.test(p) && !/node_modules\//.test(p)).sort((a, b) => a.split("/").length - b.split("/").length).slice(0, 15);
  let rootScripts = {};
  let rootScriptsFrom = null;
  const allDependencies = new Set();
  for (const p of packageFiles) {
    try {
      const pkg = JSON.parse(readFile(repo, p, ref) ?? "{}");
      if (!rootScriptsFrom && pkg.scripts) { rootScripts = pkg.scripts; rootScriptsFrom = p; }
      for (const k of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) allDependencies.add(k);
    } catch { /* not JSON: ignored */ }
  }
  const workflows = tree.filter((p) => /^\.github\/workflows\/.+\.ya?ml$/.test(p)).map((p) => ({ path: p, text: readFile(repo, p, ref) ?? "" }));
  const runs = apiOrNull(`repos/${repo}/actions/runs?branch=${encodeURIComponent(ref)}&per_page=30`)?.workflow_runs ?? [];
  const rules = apiOrNull(`repos/${repo}/rules/branches/${encodeURIComponent(ref)}`) ?? [];
  const branchProtected = apiOrNull(`repos/${repo}/branches/${encodeURIComponent(ref)}`)?.protected ?? false;
  const issues = apiAll(`repos/${repo}/issues?state=all`);
  const pulls = apiAll(`repos/${repo}/pulls?state=all`);
  // A human review: an approving review, or a review or comment with some text, by a person (not a bot), before the merge.
  const isHumanReview = (x) => x.user?.type === "User" && !/\[bot\]$/.test(x.user?.login ?? "") &&
    (x.state === "APPROVED" || (x.body ?? "").trim().length >= 10);
  for (const p of pulls.filter((x) => x.merged_at)) {
    const prCommits = apiOrNull(`repos/${repo}/pulls/${p.number}/commits?per_page=100`) ?? [];
    p.lastCommitAt = prCommits.map((c) => c.commit?.committer?.date).filter(Boolean).sort().pop() ?? null;
    const reviews = apiOrNull(`repos/${repo}/pulls/${p.number}/reviews?per_page=100`);
    const comments = apiOrNull(`repos/${repo}/issues/${p.number}/comments?per_page=100`);
    if (reviews === null && comments === null) continue;
    const beforeMerge = (x) => !x.submitted_at && !x.created_at ? true : Date.parse(x.submitted_at ?? x.created_at) <= Date.parse(p.merged_at);
    p.humanReview = [...(reviews ?? []), ...(comments ?? [])].some((x) => beforeMerge(x) && isHumanReview(x));
  }
  const commits = apiAll(`repos/${repo}/commits?sha=${encodeURIComponent(ref)}`);
  let projects = [];
  let projectsError = null;
  try { projects = readProjects(repo); } catch (e) { projectsError = String(e.stderr || e.message).split("\n")[0]; }

  const readme = files["README.md"] ?? "";
  const isUrl = (u) => { try { return Boolean(new URL(u)); } catch { return false; } };
  const gameUrl = url ?? readme.split("\n").filter((l) => /play|live|game|demo/i.test(l))
    .map((l) => /https?:\/\/[^\s)>\]`]+/.exec(l)?.[0]).find((u) => u && isUrl(u) && !/github\.com/.test(u)) ?? null;
  const live = { url: gameUrl };
  if (gameUrl) {
    live.pageStatus = await httpStatus(gameUrl);
    live.healthStatus = await httpStatus(new URL("/health", gameUrl).toString());
    live.pageOk = live.pageStatus >= 200 && live.pageStatus < 300;
    live.healthOk = live.healthStatus === 200;
  }
  return { owner: info.owner?.login ?? repo.split("/")[0], files, tree, workflows, runs, rules, branchProtected, issues, pulls, commits, projects, projectsError, rootScripts, rootScriptsFrom, allDependencies: [...allDependencies], live };
}

async function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const opts = { deadline: arg("--deadline") };
  if (opts.deadline && Number.isNaN(Date.parse(opts.deadline))) { console.error(`Not a date: ${opts.deadline}`); process.exit(2); }
  const subs = arg("--submissions")
    ? JSON.parse(readFileSync(arg("--submissions"), "utf8"))
    : arg("--repo") ? [{ repo: arg("--repo"), url: arg("--url"), quality: arg("--quality") }] : null;
  if (!subs) {
    console.error("Usage: node evaluate.mjs --repo owner/name [--url https://game/] [--quality 0-10] [--deadline ISO-date] [--json]\n       node evaluate.mjs --submissions submissions.json [--deadline ISO-date] [--json]");
    process.exit(2);
  }
  const results = [];
  for (const s of subs) {
    const repo = String(s.repo).replace(/^https:\/\/github\.com\//, "").replace(/\.git$|\/$/g, "");
    process.stderr.write(`evaluating ${repo}...\n`);
    try {
      const report = score(await collect(repo, s.url), opts);
      results.push({ ...s, repo, report, final: finalScore(report, s.quality) });
    } catch (e) {
      results.push({ ...s, repo, error: String(e.stderr || e.message).split("\n")[0] });
    }
  }
  process.stdout.write(argv.includes("--json") ? `${JSON.stringify(results, null, 2)}\n` : `${toMarkdown(results, opts)}\n`);
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main(process.argv.slice(2));
}
