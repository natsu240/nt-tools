import type { EngineInterface, ToolCallResult } from 'claude-code'

/** サブエージェントの種類ごとの、報告が満たすべき条件。 */
const REPORT_CONDITIONS: Record<string, string> = {
  'nt-developer:researcher': '公式ドキュメント・実際の API 応答・実画面・ソースコードに当たって調査し終えた結果であり、各事実に出典（URL か file:line）が付いている。',
  'nt-developer:otel-analyst': '依頼された期間・問いに答える集計結果であり、出した数値がすべて実際のクエリ結果に基づいている。',
  'nt-developer:browser-operator': '依頼された操作手順を最後まで実行し、期待結果を実際の画面で確認した結果が書かれている。',
}

function judgePrompt(condition: string, report: string): string {
  return [
    'サブエージェントの最後の発言（下の「報告」）が次の条件を満たすか判定しろ。',
    `条件: ${condition}`,
    '',
    '判定の規則:',
    '- 報告が JSON の構造化出力そのものなら合格にしろ。',
    '- 確認できなかった点が残っていても、確認を試みた手段と確認できなかった理由が書かれていれば合格にしろ。',
    '- 合格なら {"ok": true}、不合格なら {"ok": false, "reason": "<何が足りないか>"} の JSON だけを返せ。',
    '',
    '報告:',
    report,
  ].join('\n')
}

/** ツールの結果から、サブエージェントの報告の本文。 */
function reportText(result: ToolCallResult): string {
  if (typeof result.text === 'string' && result.text !== '') return result.text
  return typeof result.result === 'string' ? result.result : JSON.stringify(result.result)
}

/**
 * researcher・otel-analyst・browser-operator の報告が条件を満たさなければ、メインの Claude に差し戻しを求める文を結果に足す。
 *
 * 完了報告を返したサブエージェントは止まっているので、差し戻すのはメインの Claude だ。判定に失敗したら何も足さない。
 */
export async function judgeReport($: EngineInterface, subagentType: string, result: ToolCallResult): Promise<ToolCallResult> {
  const condition = REPORT_CONDITIONS[subagentType]
  if (condition === undefined || result.deny !== undefined || result.isError === true) return result
  // 裏で起動したときの結果は起動通知で、報告は後から task-notification で届く
  const status = (result.result as { status?: string } | undefined)?.status
  if (status === 'async_launched' || status === 'remote_launched') return result
  const answer = await $.model.complete({ model: 'haiku', prompt: judgePrompt(condition, reportText(result)), maxTokens: 300 })
  if (!answer.isAnswered) return result
  const verdict = /\{[\s\S]*\}/.exec(answer.text)?.[0]
  const parsed = verdict === undefined ? undefined : (JSON.parse(verdict) as { ok?: boolean; reason?: string })
  if (parsed?.ok !== false) return result
  const note = `⚠️ ${subagentType} の報告が条件を満たしていない: ${parsed.reason ?? '理由なし'}。SendMessage で同じエージェントに足りない点を伝えて差し戻せ。`
  return { ...result, context: [...(result.context ?? []), note] }
}
