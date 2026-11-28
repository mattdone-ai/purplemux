import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ADR-0033 §7 (amended 2026-11-28): the host CLI credential reads no workspace's ledger items or waits. A script that
// reads them unscoped (an acceptance check, an operator script) is answered 403 and measures nothing, so every read in
// the repository's scripts names its workspace's own ledger token. The deploy acceptance once failed on exactly such a
// read (rotate-seat-item measured null).

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT_DIRS = ['scripts', 'orchestration'];
const SCRIPT_FILE = /\.(c?js|mjs|ts|sh)$/;
const LEDGER_READ = /['"]ledger['"],\s*['"](show|waits)['"]|\bledger\s+(show|waits)\b/;

const scriptFiles = (): string[] => execFileSync('git', ['ls-files', '-z', '--', ...SCRIPT_DIRS], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter((file) => SCRIPT_FILE.test(file));

/** Each ledger items or waits read in `text` that names no --token-file, as `line: text`. */
const unscopedLedgerReads = (text: string): string[] => text.split('\n').flatMap((line, index) =>
  (LEDGER_READ.test(line) && !line.includes('--token-file') && !/^\s*(\/\/|#|\*)/.test(line) ? [`${index + 1}: ${line.trim()}`] : []));

describe('ledger reads in the repository scripts', () => {
  it('the judge finds an unscoped read and passes a token-file read, a comment and other commands', () => {
    expect(unscopedLedgerReads("await inst.cli(['ledger', 'show', '-w', ws, '--json']);")).toHaveLength(1);
    expect(unscopedLedgerReads('purplemux ledger waits -w "$WS" --json')).toHaveLength(1);
    expect(unscopedLedgerReads("cli(['ledger', 'show', '-w', ws, '--token-file', file])")).toEqual([]);
    expect(unscopedLedgerReads("// purplemux ledger show -w WS reads the items")).toEqual([]);
    expect(unscopedLedgerReads("cli(['ledger', 'experiments', '-w', ws]); cli(['ledger', 'token', 'issue'])")).toEqual([]);
  });

  it('every acceptance check and repo script reads ledger items and waits with the workspace\'s own token', () => {
    const files = scriptFiles();
    expect(files.length).toBeGreaterThan(20);
    const found = files.flatMap((file) => unscopedLedgerReads(fs.readFileSync(path.join(ROOT, file), 'utf8')).map((hit) => `${file}:${hit}`));
    expect(found).toEqual([]);
  });
});
