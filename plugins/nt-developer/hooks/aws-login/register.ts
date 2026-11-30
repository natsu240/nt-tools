import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { awsProfiles, runsAws } from '../guard-bash/aws'
import { awsCliErrorLines, awsLoginDenial, awsSdkErrorLines, checkAwsLogin, isAwsSdkSsoExpired, isAwsSessionExpired, startAwsLogin } from '../shell/aws-login'
import { stripQuoted } from '../shell/strip'

/** `timedOutAfterMs` は Bash の待ち上限を過ぎて裏に回されたときだけ付く。 */
type BashResult = { stdout?: string; stderr?: string; interrupted?: boolean; timedOutAfterMs?: number }

/** aws の Bash がセッション切れで失敗したら、その profile のログインを裏で起動して知らせる。aws 以外（`npx cdk` 等）も、profile を指定して中の aws-sdk が SSO 切れで失敗したら同じく起動する。時間切れ・中断で終わったら、コマンドの profile ごとにログインを確かめて知らせる。`aws login --remote` と、hook の login が動いている profile・`sso_session` への `aws login`・`aws sso login` は止める。 */
export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const denial = await awsLoginDenial($, e.command)
    if (denial !== undefined) return { deny: denial }
    const result = await next(e)
    const stripped = stripQuoted(e.command)
    if (result.deny !== undefined || /[ \t]login([ \t]|$)/m.test(stripped)) return result
    if (!runsAws(stripped)) return withSdkSsoLogin($, e.command, result)
    const { stdout = '', stderr = '', interrupted, timedOutAfterMs } = (result.result as BashResult | undefined) ?? {}
    // 時間切れ・中断は出力が空で、セッション切れかどうかも、どの aws で止まったかも出力から判定できない。
    if (interrupted === true || timedOutAfterMs !== undefined) {
      const checks: string[] = []
      for (const profile of new Set(awsProfiles(e.command))) checks.push(await checkAwsLogin($, profile))
      return checks.length === 0 ? result : { ...result, context: [...(result.context ?? []), ...checks] }
    }
    // 成功した出力にはログの本文等が入るので、失敗した結果か stderr・stdout の aws CLI 自身のエラー行だけを見る。失敗した結果は stdout・stderr を持つ形とは限らない。Bash は stderr を stdout へまとめて返すので、2>&1 が無くても stdout を見る。
    const output = result.isError === true ? JSON.stringify(result.result ?? '') : `${stderr}\n${awsCliErrorLines(stdout)}`
    if (!isAwsSessionExpired(output)) return result
    const profile = awsProfiles(e.command)[0]
    if (profile === undefined) return result
    return { ...result, context: [...(result.context ?? []), await startAwsLogin($, profile)] }
  }).catch(($, e, next) => next(e))
}

/** aws 以外のコマンドの出力が aws-sdk の SSO 切れなら、コマンドが指定した profile のログインを裏で起動し、その知らせを結果に足す。 */
async function withSdkSsoLogin($: EngineInterface, command: string, result: ToolCallResult): Promise<ToolCallResult> {
  if (result.deny !== undefined) return result
  const { stdout = '', stderr = '' } = (result.result as BashResult | undefined) ?? {}
  const output = result.isError === true ? JSON.stringify(result.result ?? '') : `${stderr}\n${awsSdkErrorLines(stdout)}`
  if (!isAwsSdkSsoExpired(output)) return result
  const profile = awsProfiles(command)[0]
  if (profile === undefined) return result
  return { ...result, context: [...(result.context ?? []), await startAwsLogin($, profile)] }
}
