import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { detectProjectFromCwd } from '../cli/helpers.js';
import { normalizeManifestProjectRoot } from '../pipeline/manifestContext.js';
import { validatePlanTargetsWithinEffectiveRoots } from '../pipeline/targetConsistency.js';
import { resolveAgentTarget } from './targetResolver.js';

function makeWorkspaceFixture(): {
  root: string;
  workspace: string;
  child: string;
  outside: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'babel-target-resolver-'));
  const workspace = join(root, 'example_game_suite');
  const child = join(workspace, 'exampleBrowserGame');
  const outside = join(root, 'OtherProject');
  mkdirSync(child, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(
    join(workspace, 'README.md'),
    '# Project Games\n\nWorkspace for game projects.\n',
    'utf-8',
  );
  writeFileSync(join(child, 'package.json'), '{"name":"example-browser-game"}\n', 'utf-8');
  writeFileSync(join(outside, 'README.md'), '# Other\n', 'utf-8');
  return { root, workspace, child, outside };
}

test('loose parent markers do not retarget a standalone folder', t => {
  const { root, child } = makeWorkspaceFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(child, 'standalone');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'TASK.md'), 'Fix a local file');
  const target = resolveAgentTarget({ cwd });
  assert.equal(target.targetRoot, cwd);
  assert.equal(target.source, 'cwd');
  const inferred = detectProjectFromCwd(cwd);
  assert.equal(inferred, 'exampleBrowserGame');
  assert.equal(resolveAgentTarget({ cwd, project: String(inferred) }).targetRoot, cwd);
  assert.equal(resolveAgentTarget({ cwd, projectRoot: child }).targetRoot, child);
});

test('repository discovery retains the nearest package and Git worktree roots', t => {
  const { root, workspace, child } = makeWorkspaceFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(workspace, '.git'));
  const cwd = join(child, 'src');
  mkdirSync(cwd);
  assert.equal(resolveAgentTarget({ cwd }).targetRoot, child);
  const nested = join(cwd, 'nested');
  mkdirSync(nested);
  writeFileSync(join(cwd, '.git'), 'gitdir: ../.git/worktrees/sample');
  assert.equal(resolveAgentTarget({ cwd: nested }).targetRoot, cwd);
});

test('a named workspace anchors package discovery without requiring Git', t => {
  const { root, workspace, child } = makeWorkspaceFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(child, 'src');
  mkdirSync(cwd);
  for (const namedProjectRoot of [workspace, child]) {
    const target = resolveAgentTarget({ cwd, namedProjectRoot, project: 'example' });
    assert.equal(target.targetRoot, child);
    assert.equal(target.workspaceRoot, namedProjectRoot);
  }
  assert.equal(resolveAgentTarget({ cwd }).targetRoot, cwd);
});

test('an exact project label recovers its marked ancestor without conflating aliases', t => {
  const { root } = makeWorkspaceFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'docs.v2');
  const cwd = join(folder, 'nested');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(folder, 'README.md'), '# Example');
  assert.equal(resolveAgentTarget({ cwd, project: 'docs.v2', recoveryByName: true }).targetRoot, folder);
  assert.equal(resolveAgentTarget({ cwd, project: 'docs_v2', recoveryByName: true }).targetRoot, cwd);
  assert.equal(resolveAgentTarget({ cwd }).targetRoot, cwd);
});

test('target resolver prefers active child repo over named parent workspace', () => {
  const fixture = makeWorkspaceFixture();
  try {
    const target = resolveAgentTarget({
      project: 'example_game_suite',
      namedProjectRoot: fixture.workspace,
      cwd: fixture.child,
    });

    assert.equal(target.targetRoot, fixture.child);
    assert.equal(target.workspaceRoot, fixture.workspace);
    assert.equal(target.source, 'current_repo');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('target resolver lets explicit project roots win over cwd and named projects', () => {
  const fixture = makeWorkspaceFixture();
  try {
    const target = resolveAgentTarget({
      project: 'example_game_suite',
      projectRoot: fixture.workspace,
      namedProjectRoot: fixture.child,
      cwd: fixture.outside,
    });

    assert.equal(target.targetRoot, fixture.workspace);
    assert.equal(target.source, 'explicit_project_root');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('target resolver still supports named parent projects outside their workspace', () => {
  const fixture = makeWorkspaceFixture();
  try {
    const target = resolveAgentTarget({
      project: 'example_game_suite',
      namedProjectRoot: fixture.workspace,
      cwd: fixture.outside,
    });

    assert.equal(target.targetRoot, fixture.workspace);
    assert.equal(target.workspaceRoot, fixture.workspace);
    assert.equal(target.source, 'named_project');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('manifest target path is clamped to authoritative project root', () => {
  const fixture = makeWorkspaceFixture();
  try {
    const manifest = normalizeManifestProjectRoot(
      {
        target_project: 'example_game_suite',
        target_project_path: '/tmp/example_game_suite',
      } as any,
      undefined,
      {
        authoritativeProjectRoot: fixture.child,
      },
    );

    assert.equal(manifest.target_project_path, fixture.child);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('target consistency blocks absolute planned tool targets outside effective root', () => {
  const fixture = makeWorkspaceFixture();
  try {
    const result = validatePlanTargetsWithinEffectiveRoots({
      effectiveTargetRoot: fixture.child,
      approvedRoots: [fixture.workspace],
      targets: [join(fixture.child, 'package.json'), join(fixture.root, 'outside.txt')],
    });

    assert.equal(result.ok, false);
    assert.match(result.violations[0] ?? '', /outside the resolved target root/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('target consistency resolves relative tool targets against effective root', () => {
  const fixture = makeWorkspaceFixture();
  try {
    const inside = validatePlanTargetsWithinEffectiveRoots({
      effectiveTargetRoot: fixture.child,
      approvedRoots: [],
      targets: ['README.md'],
    });
    assert.equal(inside.ok, true);

    const outside = validatePlanTargetsWithinEffectiveRoots({
      effectiveTargetRoot: fixture.child,
      approvedRoots: [],
      targets: ['..\\README.md'],
    });
    assert.equal(outside.ok, false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
