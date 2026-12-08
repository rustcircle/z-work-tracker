#!/usr/bin/env node
// The two Mac-side steps of `pnpm msix:vm` that the GitHub workflow wack.yml needs, as commands, so that the run on an x64 Windows runner signs and reads
// exactly as the run with the VM does:
//   node scripts/wack-ci.mjs sign <store.msix> <out-dir>   signs a copy for the Windows App Certification Kit alone (signWackCopy), and prints its thumbprint
//   node scripts/wack-ci.mjs report <wack-report.xml>      prints the parsed report (parseWackReport, formatWackReport); exit 0 on a pass, 2 otherwise
// The Store package itself is never signed or changed: signWackCopy checks its SHA-256 before and after.
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';

import { formatWackReport, parseWackReport, reportPasses, signWackCopy } from './msix-vm.mjs';

/** Runs one command. Returns the exit code. */
export function main(argv, { out = console.log, env = process.env } = {}) {
  const [command, ...rest] = argv;
  if (command === 'sign' && rest.length === 2) {
    const [storePackage, outDir] = rest;
    const done = signWackCopy({ storePackage, outDir, env, say: out });
    out(`Signed copy: ${done.signedFile} (${done.signedBytes} bytes, SHA-256 ${done.signedSha256})`);
    out(`Certificate: ${done.certificateFile}, thumbprint ${done.certificate.thumbprint}`);
    // For the next steps of the workflow.
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `thumbprint=${done.certificate.thumbprint}\nwack_file=${done.signedFile}\ncertificate_file=${done.certificateFile}\n`);
    return 0;
  }
  if (command === 'report' && rest.length === 1) {
    const report = parseWackReport(readFileSync(rest[0]));
    for (const line of formatWackReport(report)) out(line);
    for (const problem of report.problems) out(`Note: ${problem}`);
    return reportPasses(report) ? 0 : 2;
  }
  out('Usage: node scripts/wack-ci.mjs sign <store.msix> <out-dir> | report <wack-report.xml>');
  return 1;
}

const real = (path) => {
  try {
    return path ? realpathSync(path) : null;
  } catch {
    return null;
  }
};
// Run as a command (not imported by a test). By real path, so a drive letter's case on Windows doesn't matter.
if (real(process.argv[1]) !== null && real(process.argv[1]) === real(import.meta.filename)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
