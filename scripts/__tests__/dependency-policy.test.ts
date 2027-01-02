import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

// Read the settings the package manager actually sees in each project.
// Request one key at a time to keep registry credentials out of test output.
describe.each(['.', 'mcp'])('dependency policy in %s', (cwd) => {
  function setting(key: string) {
    return execFileSync('pnpm', ['config', 'get', key], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
    }).trim()
  }

  it('blocks exotic transitive sources', () => {
    expect(setting('blockExoticSubdeps')).toBe('true')
  }, 15_000)

  it('waits at least seven days before resolving new releases', () => {
    expect(Number(setting('minimumReleaseAge'))).toBeGreaterThanOrEqual(7 * 24 * 60)
  }, 15_000)

  it('rejects publishing trust downgrades', () => {
    expect(setting('trustPolicy')).toBe('no-downgrade')
  }, 15_000)
})
