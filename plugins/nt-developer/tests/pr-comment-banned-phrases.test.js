import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const TSV = new URL('../skills/pr-comment/banned-phrases.tsv', import.meta.url)

/**
 * 本文に当たった行の直し方を返す。hook の bannedPhrases と同じく、1列目を m フラグの正規表現として読む。
 */
async function hits(body) {
  const rows = (await readFile(TSV, 'utf8')).split('\n').map(line => line.split('\t')).filter(([pattern]) => pattern)
  return rows.filter(([pattern]) => new RegExp(pattern, 'm').test(body)).map(([, fix]) => fix)
}

test('AI のアカウントへのメンションは止める', async () => {
  for (const body of ['@claude', '@Copilot さん', '、@claude', '@claude.', '確認\n@copilot']) {
    assert.ok((await hits(body)).some(fix => fix.includes('メンションするな')), body)
  }
})

test('メールアドレス・別の login・コードの引用は止めない', async () => {
  for (const body of ['nk@claude.ai', '@claude-bot', '@claudex', '`@claude` で起動する']) {
    assert.deepEqual(await hits(body), [], body)
  }
})
