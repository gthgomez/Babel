import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTruthyEnvFlag } from '../utils/envFlags.js';

export interface ThoughtCaptureEntry {
  turn: number;
  ts: string;
}

/** Log opt-in timing metadata. Read current consent before each append. */
export function captureThought(runDir: string, turn: number): void {
  if (!isTruthyEnvFlag(process.env['BABEL_CHAT_CAPTURE_THOUGHTS'])) return;
  const entry: ThoughtCaptureEntry = { turn, ts: new Date().toISOString() };
  appendFileSync(join(runDir, 'thoughts.jsonl'), JSON.stringify(entry) + '\n', 'utf-8');
}
