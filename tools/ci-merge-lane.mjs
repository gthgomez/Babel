#!/usr/bin/env node
// Compare the candidate decision with policy from the exact checkout base.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const FAST_PREFIXES = ["docs/", "skills/", "02_Skills/", ".agents/skills/"];
const FAST_FILES = new Set(["README.md", "LICENSE", "CHANGELOG.md", "CONTRIBUTING.md"]);
const LANES = ["documentation", "integration", "comprehensive", "release"];
const COMPATIBILITY_LANES = new Set(["comprehensive", "release"]);
const SUPPORTED_OS = ["ubuntu-latest", "windows-latest", "macos-latest"];
const SUPPORTED_NODE = ["22.19.0", "24.13.1", "24"];

// Ordinary integration retains the complete product test inventory and all
// native OSes. Only the extra source/Node compatibility rows are deferred.
// A directory-wide rule would let newly added runtime and fixture helpers
// reduce their own coverage without a reviewed policy change.
const REPRESENTATIVE_CONSUMER_PATHS = new Set([
  "babel-cli/src/ui/waterfallRenderer.ts",
  "babel-cli/src/ui/waterfall-renderers.test.ts",
  "babel-cli/src/ui/waterfall-renderers.test.ts.snap",
  "babel-cli/src/ui/renderers-snapshot.test.ts",
  "babel-cli/src/ui/renderers-snapshot.test.ts.snap",
  "babel-cli/src/runners/providerResponseStream.ts",
  "babel-cli/src/runners/providerResponseStream.test.ts",
]);

const FOCUSED_FAMILIES = [
  [/^src\/ui\//, ["src/ui/renderers-snapshot.test.ts", "src/ui/waterfall-renderers.test.ts"]],
  [/^src\/(?:bridge\/.*[Tt]ransport|runners\/.*(?:[Tt]ransport|[Ss]tream))/, [
    "src/runners/providerResponseStream.test.ts",
    "src/runners/transportConformance.test.ts",
  ]],
  [/(?:[Ww]indows|[Pp]atchCompensation)/, [
    "src/agent/patchCompensation.test.ts",
    "src/windowsDescendantSettlement.test.ts",
  ]],
];

function isDocumentation(file) {
  return !/[\x00-\x1f\x7f]/u.test(file) &&
    (FAST_FILES.has(file) || FAST_PREFIXES.some((prefix) => file.startsWith(prefix)));
}

/** Paths that always force the full matrix (trusted; evaluated before lane logic). */
export const TRUSTED_ALWAYS_FULL_PREFIXES = [
  ".github/",
  "config/review-risk-policy.json",
  "POLICY_MANIFEST.json",
  "scripts/agent-pr-gate",
  "scripts/trusted-merge-gate",
  "tools/ci-merge-lane",
  "tools/ci-workflow-coverage",
  "tools/run-public-secret-scan",
  "tools/check-public-content-policy",
  "babel-cli/src/",
  "babel-desktop/",
  "prompt_catalog.yaml",
];

/**
 * Changes here require installer-lifecycle on pull requests. Single-sourced in
 * config/review-risk-policy.json (shared with the PowerShell gate). A missing
 * or unreadable policy fails closed to a catch-all so lane classification can
 * never silently skip the installer.
 */
const POLICY_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "config", "review-risk-policy.json");
const POLICY_PREFIX_FALLBACK = [""];
const RISK_POLICY = (() => {
  try {
    return JSON.parse(readFileSync(POLICY_PATH, "utf8"));
  } catch {
    return null;
  }
})();

function policyPrefixes(field) {
  const prefixes = RISK_POLICY?.[field];
  return Array.isArray(prefixes) && prefixes.length > 0 && prefixes.every((p) => typeof p === "string" && p)
    ? prefixes : POLICY_PREFIX_FALLBACK;
}

export const INSTALLER_SENSITIVE_PREFIXES = policyPrefixes("installerSensitivePrefixes");
const PROTECTED_PREFIXES = [...policyPrefixes("criticalPrefixes"), ...policyPrefixes("hostProtectedPrefixes")]
  .map((prefix) => prefix.toLowerCase());

function fileMatchesPrefix(file, prefixes) {
  return prefixes.some((prefix) => file === prefix || file.startsWith(prefix));
}

export function trustedPathForcesFullLane(files) {
  const meaningful = files.filter((file) => file && !file.endsWith("/"));
  return meaningful.some((file) => fileMatchesPrefix(file, TRUSTED_ALWAYS_FULL_PREFIXES));
}

/** Desktop packaging inputs. Pull requests touching these build the Linux AppImage. */
export const LINUX_DESKTOP_PACKAGE_PATHS = [
  "babel-desktop/",
  "babel-cli/scripts/research-v2-canvas-platform-binding.mjs",
  "babel-cli/scripts/research-v2-canvas-vendor-allowlist.mjs",
  ".github/workflows/typecheck.yml",
  ".github/workflows/release.yml",
  "tools/resolve-release-tag.mjs",
];

export function linuxDesktopPackageChange(files) {
  const meaningful = files.filter((file) => file && !file.endsWith("/"));
  return meaningful.some((file) => LINUX_DESKTOP_PACKAGE_PATHS.some((entry) =>
    entry.endsWith("/") ? file.startsWith(entry) : file === entry));
}

export function installerSensitiveChange(files) {
  const meaningful = files.filter((file) => file && !file.endsWith("/"));
  return meaningful.some((file) => fileMatchesPrefix(file, INSTALLER_SENSITIVE_PREFIXES));
}

export function classifyMergeLane({ event, labels = [], files = [] }) {
  const labelSet = new Set(labels.map((label) => String(label).trim()).filter(Boolean));
  if (event !== "pull_request") return { full: true, installer: true };
  const meaningful = files.filter((file) => file && !file.endsWith("/"));
  const fullCi = labelSet.has("full-ci");
  const installerFromPaths = installerSensitiveChange(meaningful);
  if (trustedPathForcesFullLane(meaningful)) {
    return { full: true, installer: fullCi || installerFromPaths };
  }
  const docsOnly = meaningful.length > 0 && meaningful.every(isDocumentation);
  return { full: fullCi || !docsOnly, installer: fullCi || installerFromPaths };
}

export function planQualification(input) {
  const { event, files = [] } = input;
  const { full, installer } = classifyMergeLane({ event, files });
  let lane;
  let reason;
  if (event !== "pull_request") {
    lane = "release";
    reason = "Integrated source requires release compatibility evidence";
  } else if (files.some((file) => fileMatchesPrefix(file.toLowerCase(), PROTECTED_PREFIXES))) {
    lane = "comprehensive";
    reason = "Trusted risk policy identifies protected inputs";
  } else if (!full && !installer) {
    lane = "documentation";
    reason = "Only reviewed documentation and skill paths changed";
  } else if (!installer && files.length && files.every((file) =>
    isDocumentation(file) || REPRESENTATIVE_CONSUMER_PATHS.has(file))) {
    lane = "integration";
    reason = "Reviewed renderer or stream paths retain both product platforms and installed coverage on every OS";
  } else {
    lane = "comprehensive";
    reason = "The diff contains shared, protected, packaging or unclassified inputs";
  }
  return {
    version: 1, lane, installer, linuxDesktop: linuxDesktopPackageChange(files), reason,
    matrix: lane === "documentation" ? null : consumerMatrix(lane),
  };
}

function validConsumerMatrix(matrix) {
  return ["os", "node"].every((key) => Array.isArray(matrix?.[key]) &&
    matrix[key].length > 0 && matrix[key].every((value) => typeof value === "string" && /^[\w.-]+$/.test(value)));
}

export function bindQualification(candidate, base) {
  if (base?.version !== 1 || !LANES.includes(base.lane) ||
      typeof base.installer !== "boolean" || typeof base.linuxDesktop !== "boolean" ||
      (base.lane === "documentation" ? base.matrix !== null : !validConsumerMatrix(base.matrix))) {
    return {
      ...candidate, lane: "comprehensive", installer: true,
      matrix: consumerMatrix("comprehensive"),
      reason: "Compatible trusted base policy is unavailable",
    };
  }
  const conservative = LANES.indexOf(base.lane) > LANES.indexOf(candidate.lane);
  const lane = conservative ? base.lane : candidate.lane;
  const matrix = lane === "documentation" ? null : consumerMatrix(lane);
  if (matrix && base.matrix) {
    for (const axis of ["os", "node"]) matrix[axis] = [...new Set([...matrix[axis], ...base.matrix[axis]])];
  }
  return {
    ...candidate,
    lane, matrix,
    installer: candidate.installer || base.installer,
    linuxDesktop: candidate.linuxDesktop || base.linuxDesktop,
    reason: conservative ? "Trusted base policy requires higher coverage" : candidate.reason,
  };
}

export function consumerMatrix(lane) {
  if (!COMPATIBILITY_LANES.has(lane) && lane !== "integration") {
    throw new Error("This lane has no consumer coverage");
  }
  return { os: [...SUPPORTED_OS], node: lane === "integration" ? ["24.13.1"] : [...SUPPORTED_NODE] };
}

function draftFeedback(files) {
  const paths = files.filter((file) => file.startsWith("babel-cli/")).map((file) => file.slice("babel-cli/".length));
  const tests = new Set();
  for (const path of paths) {
    if (/^src\/[\w./-]+\.test\.ts$/.test(path) && !path.includes("..")) tests.add(path);
    else if (/^src\/[\w./-]+\.ts$/.test(path) && !path.includes("..")) tests.add(path.replace(/\.ts$/, ".test.ts"));
    for (const [pattern, family] of FOCUSED_FAMILIES) {
      if (pattern.test(path)) for (const test of family) tests.add(test);
    }
  }
  const selected = [...tests].filter((path) => existsSync(join("babel-cli", path))).slice(0, 12);
  const sourceOnly = new Set(FOCUSED_FAMILIES.flatMap(([, family]) => family));
  return {
    cli: paths.length > 0,
    os: paths.some((path) => /(?:[Ww]indows|[Pp]atchCompensation)/.test(path)) ? "windows-latest" : "ubuntu-latest",
    tests: selected,
    build: selected.some((path) => !sourceOnly.has(path)),
  };
}

function runDraftTests() {
  const paths = JSON.parse(process.env.DRAFT_TESTS || "[]");
  if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string" ||
      !/^src\/[\w./-]+\.test\.ts$/.test(path) || path.includes(".."))) {
    throw new Error("Invalid draft test selection");
  }
  if (!paths.length) return;
  const env = { ...process.env, FORCE_COLOR: "1" };
  delete env.NO_COLOR;
  delete env.UPDATE_SNAPSHOTS;
  const result = spawnSync(process.execPath, [
    "--import", "tsx", "--import", "./src/testinfra/register-no-ambient-inference.mjs",
    "--test-concurrency=1", "--test", ...paths,
  ], {
    cwd: "babel-cli", env, stdio: "inherit", windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

export function combineMergeLanes(headLane, baseLane) {
  return {
    full: Boolean(headLane.full || baseLane.full),
    installer: Boolean(headLane.installer || baseLane.installer),
  };
}

export function changedFilesForLane({ event, baseSha }) {
  if (event !== "pull_request") return [];
  if (!/^[0-9a-f]{40}$/i.test(baseSha || "")) {
    throw new Error("pull_request lane classification requires a 40-character BASE_SHA");
  }
  const out = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", `${baseSha}...HEAD`], { encoding: "utf8" });
  return out.split("\0").filter(Boolean);
}

export async function classifyFromBaseSha(baseSha, input, root = process.cwd(), mode = "legacy") {
  if (!/^[0-9a-f]{40}$/i.test(baseSha || "")) throw new Error("Exact base commit required");
  const read = (path) => execFileSync("git", ["--no-replace-objects", "show", `${baseSha}:${path}`], { cwd: root, encoding: "utf8", windowsHide: true });
  const src = read("tools/ci-merge-lane.mjs");
  const policy = read("config/review-risk-policy.json");
  const dir = mkdtempSync(join(tmpdir(), "babel-base-lane-"));
  try {
    mkdirSync(join(dir, "tools"));
    mkdirSync(join(dir, "config"));
    const modulePath = join(dir, "tools", "ci-merge-lane.mjs");
    writeFileSync(modulePath, src);
    writeFileSync(join(dir, "config", "review-risk-policy.json"), policy);
    const mod = await import(pathToFileURL(modulePath).href);
    if (mode === "qualification") return typeof mod.planQualification === "function" ? mod.planQualification(input) : null;
    if (typeof mod.classifyMergeLane !== "function") {
      throw new Error("Base merge-lane module is missing classifyMergeLane");
    }
    return mod.classifyMergeLane(input);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv[2] === "--run-draft-tests") return runDraftTests();
  const event = process.env.EVENT_NAME || "";
  const baseSha = process.env.BASE_SHA || "";
  if (event === "pull_request") {
    const headSha = process.env.HEAD_SHA || "";
    const parents = execFileSync("git", ["--no-replace-objects", "show", "-s", "--format=%P", "HEAD"], { encoding: "utf8" }).trim();
    if (!/^[a-f0-9]{40}$/.test(headSha) || parents !== `${baseSha} ${headSha}`) {
      throw new Error("Checkout does not bind the expected pull request base and head");
    }
  }
  const files = changedFilesForLane({ event, baseSha });
  const input = { event, files };
  let plan = planQualification(input);
  if (event === "pull_request") {
    let basePlan = null;
    try {
      basePlan = await classifyFromBaseSha(baseSha, input, process.cwd(), "qualification");
    } catch {
      // An unreadable base can only raise the required coverage.
    }
    plan = bindQualification(plan, basePlan);
  }
  const draft = event === "pull_request" && process.env.IS_DRAFT === "true";
  const lane = draft ? "development" : plan.lane;
  const full = lane === "integration" || COMPATIBILITY_LANES.has(lane);
  const feedback = draft ? draftFeedback(files) : { cli: false, os: "ubuntu-latest", tests: [], build: false };
  const lines = [
    `lane=${lane}`,
    `full=${full}`,
    `compatibility=${COMPATIBILITY_LANES.has(lane)}`,
    `installer=${!draft && plan.installer}`,
    `linux_desktop=${!draft && event === "pull_request" && plan.linuxDesktop}`,
    `consumer_matrix=${JSON.stringify(full ? plan.matrix : {})}`,
    `draft_cli=${feedback.cli}`,
    `draft_os=${feedback.os}`,
    `draft_tests=${JSON.stringify(feedback.tests)}`,
    `draft_build=${feedback.build}`,
  ];
  process.stderr.write(`Qualification lane ${lane}: ${draft ? "Draft feedback only" : plan.reason}\n`);
  process.stderr.write("Security, public-content, metadata contracts and policy integrity run in every lane.\n");
  if (draft) {
    process.stderr.write(`Merge qualification is deferred. Focused CLI tests selected: ${feedback.tests.length}.\n`);
  } else if (full) {
    process.stderr.write("Linux and Windows product suites, architecture, Docker and native platform tests are required.\n");
    process.stderr.write(lane === "integration"
      ? "Install on Linux, Windows and macOS using pinned Node 24. Extra Node versions and source-build rows qualify on main.\n"
      : "All supported OS and Node consumer install and source-build combinations are required.\n");
    process.stderr.write(`Windows installer lifecycle: ${plan.installer ? "required" : "outside this change scope"}.\n`);
  } else {
    process.stderr.write("Product, installer and consumer suites are outside the reviewed documentation scope.\n");
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
