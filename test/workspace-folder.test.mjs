import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { allocateSessionWorkspace } from '../index.js'

test('会话编号目录：忽略 NaN/非数字目录，按 001、002… 递增（修复 match[1] undefined → NaN）', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-ws-folder-'))
  fs.mkdirSync(path.join(base, '001'))
  fs.mkdirSync(path.join(base, '007'))
  fs.mkdirSync(path.join(base, 'NaN'))
  fs.mkdirSync(path.join(base, 'abc'))
  const first = allocateSessionWorkspace(base)
  assert.equal(first.number, '008')
  assert.equal(path.basename(first.dir), '008')
  const second = allocateSessionWorkspace(base)
  assert.equal(second.number, '009')
  fs.rmSync(base, { recursive: true, force: true })
})

test('会话编号目录：空 workspace 从 001 开始，连续分配到 010', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-ws-empty-'))
  const first = allocateSessionWorkspace(base)
  assert.equal(first.number, '001')
  for (let i = 2; i <= 10; i += 1) {
    assert.equal(allocateSessionWorkspace(base).number, String(i).padStart(3, '0'))
  }
  fs.rmSync(base, { recursive: true, force: true })
})
