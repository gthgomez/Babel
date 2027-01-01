/**
 * One-step diff review that snapshots and restores the composer draft.
 * Reuses git + pager primitives; does not invent a new diff engine.
 */

import { accentBright, error, muted, success } from './theme.js'
import { sanitizeUntrustedTerminalBlock } from './sanitize.js'
import { runGitCommand } from '../utils/gitExec.js';
import { PagerOverlay } from './pagerOverlay.js';
import { ScrollbackBuffer } from './scrollback.js';

export interface ReviewDiffState {
  files: string[];
  draft: string;
  cwd?: string;
}

export interface DiffReviewPorts {
  history?: string
  getDiff: () => Promise<string> | string;
  getComposerDraft: () => string;
  setComposerDraft: (text: string) => void;
}

let lastReview: ReviewDiffState = { files: [], draft: '' };

export function rememberReviewDiff(state: ReviewDiffState): void {
  lastReview = {
    files: [...state.files],
    draft: state.draft,
    ...(state.cwd !== undefined ? { cwd: state.cwd } : {}),
  };
}

export function getLastReviewDiff(): ReviewDiffState {
  return {
    files: [...lastReview.files],
    draft: lastReview.draft,
    ...(lastReview.cwd !== undefined ? { cwd: lastReview.cwd } : {}),
  };
}

export function resetReviewDiffForTests(): void {
  lastReview = { files: [], draft: '' };
}

export async function collectWorkspaceDiff(cwd: string): Promise<string> {
  const result = await runGitCommand(
    ['diff', '--no-ext-diff', '--binary', '--color=never'],
    cwd,
  );
  const staged = await runGitCommand(
    ['diff', '--cached', '--no-ext-diff', '--binary', '--color=never'],
    cwd,
  );
  const untracked = runGitCommand(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    cwd,
  );
  if ([result, staged, untracked].some(probe => probe.status !== 0)) {
    return 'Diff unavailable. Check the repository and the protected Git installation.'
  }
  const parts = [result.stdout.trim(), staged.stdout.trim()].filter(Boolean);

  if (untracked.status === 0 && untracked.stdout.length > 0) {
    const paths = untracked.stdout.split('\0').filter(Boolean);
    for (const path of paths) {
      const fileDiff = runGitCommand(
        ['diff', '--no-index', '--no-ext-diff', '--binary', '--color=never', '--', '/dev/null', path],
        cwd,
      );
      // git diff --no-index returns 1 when the files differ. Its binary form
      // reports a safe summary instead of copying binary bytes to the pager.
      if (fileDiff.status !== 0 && fileDiff.status !== 1) {
        parts.push('# Diff unavailable for ' + JSON.stringify(path))
      }
      if ((fileDiff.status === 0 || fileDiff.status === 1) && fileDiff.stdout.trim()) {
        parts.push(`# Untracked file: ${JSON.stringify(path)}\n${fileDiff.stdout.trim()}`);
      }
    }
  }

  return parts.join('\n\n') || '(no unstaged or staged changes)';
}

/**
 * Open the relevant diff, then restore composer text exactly.
 */
export async function openDiffReview(ports: DiffReviewPorts): Promise<{
  restoredDraft: string;
  diffText: string;
}> {
  const draftBefore = ports.getComposerDraft();
  const diffText = await ports.getDiff();
  const buffer = new ScrollbackBuffer()
  const lines = sanitizeUntrustedTerminalBlock(diffText).split('\n')
  buffer.push(accentBright('[o o] BABEL  /  Review changes'))
  buffer.push(muted('Workspace diff  ·  Includes local edits  ·  Read only'))
  if (ports.history) buffer.push(muted('Last turn (historical)  ·  ' + sanitizeUntrustedTerminalBlock(ports.history).replace(/\n/g, ' ')))
  buffer.push('')
  for (const line of lines) {
    if (/^(diff --git |@@ |--- |\+\+\+ |# Untracked file:)/.test(line)) buffer.push(accentBright(line))
    else if (line.startsWith('+')) buffer.push(success(line))
    else if (line.startsWith('-')) buffer.push(error(line))
    else buffer.push(line)
  }
  buffer.setViewportOffset(Math.max(0, buffer.totalLines - Math.max(3, (process.stdout.rows || 24) - 1)))
  try {
    await PagerOverlay.show(buffer)
  } finally {
    ports.setComposerDraft(draftBefore)
  }
  return { restoredDraft: draftBefore, diffText };
}

export async function openLastReviewDiff(ports: {
  getComposerDraft: () => string;
  setComposerDraft: (text: string) => void;
  cwd?: string;
  history?: string
}): Promise<{ restoredDraft: string; diffText: string }> {
  const cwd = ports.cwd ?? lastReview.cwd ?? process.cwd();
  return openDiffReview({
    ...(ports.history ? { history: ports.history } : {}),
    getDiff: () => collectWorkspaceDiff(cwd),
    getComposerDraft: ports.getComposerDraft,
    setComposerDraft: ports.setComposerDraft,
  });
}
