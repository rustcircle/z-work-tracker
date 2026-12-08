/** Runs one command of the certification workflow (`sign <store.msix> <out-dir>` or `report <wack-report.xml>`). Returns the exit code: 0, 1 for a wrong command, 2 for a report that did not pass. */
export function main(argv: readonly string[], options?: { out?: (line: string) => void; env?: Readonly<Record<string, string | undefined>> }): number;
