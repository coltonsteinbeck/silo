export function classifyAudit(
  exitCode: number,
  output: string
): 'clean' | 'findings' | 'incomplete' {
  try {
    const report: unknown = JSON.parse(output);
    if (!report || typeof report !== 'object' || Array.isArray(report)) return 'incomplete';
    const advisories = Object.values(report);
    if (advisories.length === 0) return exitCode === 0 ? 'clean' : 'incomplete';
    if (
      (exitCode === 0 || exitCode === 1) &&
      advisories.every(entries => Array.isArray(entries) && entries.length > 0)
    ) {
      return 'findings';
    }
  } catch {
    return 'incomplete';
  }
  return 'incomplete';
}

if (import.meta.main) {
  for (const mode of ['production', 'full']) {
    const args = mode === 'production' ? ['--production'] : [];
    const { exitCode, stdout } = Bun.spawnSync(
      [process.execPath, '--no-env-file', 'audit', '--json', ...args],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' }
    );
    const result = classifyAudit(exitCode, stdout.toString());
    if (result !== 'clean') {
      console.error(
        result === 'findings'
          ? `The ${mode} dependency audit reported advisories.`
          : `The ${mode} dependency audit could not complete.`
      );
      process.exitCode = 1;
    }
  }
}
