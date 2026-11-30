import type { Register, ToolCallResult } from 'claude-code'

const HOW_TO_SEND =
  'Orca のチャットは `orca agent list --json` で探し、`orca orchestration send --to orca_session_id:<id> --type handoff --subject <件名> --body <本文>` で送れ（`--chat <id>` は run_required で失敗する）。送り先は一覧のワークツリー名とタブ名で選べ。'

const LIST_NOTE = `ListAgents に Orca のチャットは出ない。ここに無いことを、送り先が無い理由にするな。${HOW_TO_SEND}`
const SEND_FAILED_NOTE = `送れなかったのは相手のプロセスが入れ替わっただけかもしれない。相手の作業が終わったと言い切るな。${HOW_TO_SEND}`

/** ListAgents に出た別のセッションのソケットが消えたときの SendMessage のエラー文。 */
const PEER_GONE = /peer process may have restarted|\/cc-socks\//

const withNote = (result: ToolCallResult, note: string): ToolCallResult =>
  result.deny !== undefined ? result : { ...result, context: [...(result.context ?? []), note] }

const errorText = (result: ToolCallResult): string => `${result.text ?? ''}\n${typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? '')}`

/** ListAgents の結果と、別のセッションへ送れなかった SendMessage の結果に、Orca のチャットへの送り方を添える。 */
export const register: Register = on => {
  on('tool.call', { tool: 'ListAgents' }, async ($, e, next) => {
    const result = await next(e)

    return result.deny === undefined && result.isError !== true ? withNote(result, LIST_NOTE) : result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'SendMessage' }, async ($, e, next) => {
    const result = await next(e)

    return result.isError === true && PEER_GONE.test(errorText(result)) ? withNote(result, SEND_FAILED_NOTE) : result
  }).catch(($, e, next) => next(e))
}
