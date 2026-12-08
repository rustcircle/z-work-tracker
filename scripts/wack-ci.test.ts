import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { sampleWackReport } from './msix-vm.mjs';
import { main } from './wack-ci.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function reportFile(failing: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'zwt-wack-ci-'));
  dirs.push(dir);
  const file = join(dir, 'wack-report.xml');
  writeFileSync(file, sampleWackReport({ failing }));
  return file;
}

describe('wack-ci, the steps of the certification workflow', () => {
  it('reads a report as msix:vm does: 0 for a pass, 2 for a fail, with every test listed', () => {
    const lines: string[] = [];
    expect(main(['report', reportFile(false)], { out: (l: string) => lines.push(l) })).toBe(0);
    expect(lines[0]).toMatch(/overall result PASS/);
    const failed: string[] = [];
    expect(main(['report', reportFile(true)], { out: (l: string) => failed.push(l) })).toBe(2);
    expect(failed.join('\n')).toMatch(/FAIL/);
  });

  it('says how it is used, and exits 1, for anything else', () => {
    const lines: string[] = [];
    expect(main(['sign', 'only-one'], { out: (l: string) => lines.push(l) })).toBe(1);
    expect(main([], { out: (l: string) => lines.push(l) })).toBe(1);
    expect(lines.every((l) => l.startsWith('Usage:'))).toBe(true);
  });
});
