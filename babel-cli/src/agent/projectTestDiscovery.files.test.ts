import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverProjectTestCommands, formatTestDiscoveryGuidance } from './projectTestDiscovery.js'

test('test guidance follows declared runners and actual configuration', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-test-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = (name: string, files: Record<string, string>) => {
    const dir = join(root, name)
    for (const [path, content] of Object.entries(files)) {
      const target = join(dir, path)
      mkdirSync(join(target, '..'), { recursive: true }); writeFileSync(target, content)
    }
    return discoverProjectTestCommands(dir, { includeUnittestHints: true })
  }
  for (const manager of ['pnpm', 'yarn', 'bun', 'npm']) {
    const commands = fixture(manager, { 'package.json': JSON.stringify({ packageManager: `${manager}@9.0.0`, scripts: { test: 'node --test', 'test:unit': 'node --test', 'test:bad && echo untrusted': 'node --test' } }) })
    assert.equal(commands[0]?.command, manager === 'npm' ? 'npm test' : `${manager} run test`)
    assert.doesNotMatch(formatTestDiscoveryGuidance(commands), /untrusted/)
  }
  assert.equal(fixture('lock', { 'package.json': '{"scripts":{"test":"node --test"}}', 'pnpm-lock.yaml': 'lockfileVersion: 9\n' })[0]?.command, 'pnpm run test')
  assert.deepEqual(fixture('format-only', { 'pyproject.toml': '[tool.black]\nline-length=80\n', 'setup.cfg': '[flake8]\n' }), [])
  assert.equal(fixture('pytest', { 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths=["tests"]\n' })[0]?.command, 'python -m pytest')
  assert.equal(fixture('gradle', { 'build.gradle': 'plugins {}\n' })[0]?.command, 'gradle test')
  assert.equal(fixture('wrapper', { 'build.gradle': 'plugins {}\n', [process.platform === 'win32' ? 'gradlew.bat' : 'gradlew']: '' })[0]?.command, process.platform === 'win32' ? '.\\gradlew.bat test' : './gradlew test')
  const nested = fixture('unittest', { 'tests/test_money.py': 'import unittest\n', 'tests/__init__.py': '' })
  assert.equal(nested[0]?.command, `${process.platform === 'win32' ? 'python' : 'python3'} -m unittest discover -s tests`)
})
