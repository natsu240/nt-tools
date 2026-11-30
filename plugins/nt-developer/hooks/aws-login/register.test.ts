import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

const EXPIRED = 'Error when retrieving token from sso: Token has expired and refresh failed'
const SDK_SSO_EXPIRED = 'SSOTokenProviderFailure: SSO Token refresh failed. Please log in using "aws sso login"\n    at SSOTokenProvider.load (node_modules/aws-sdk/lib/token/sso_token_provider.js:44:23)\n'

/** `aws configure get sso_session` の結果。ssoProfiles に入る profile だけが `sso_session` を持つ。 */
function configureGet(argv: readonly string[], ssoProfiles: readonly string[]) {
  const profile = argv[argv.indexOf('--profile') + 1] ?? ''
  return ssoProfiles.includes(profile) ? ran('acme\n') : ran('', 1)
}

/** Bash の結果に stderr を返し、aws login の実行と次の入力を拾う。hangLogin なら login は終わらない。ssoProfiles は `sso_session` を持つ profile。 */
function awsEngine(on: On, stderr: string, env: Record<string, string> = {}, stdout = '', hangLogin = false, ssoProfiles: readonly string[] = []) {
  const clock = mock.clock(on)
  stubEngine(on)
  const logins: string[][] = []
  const submitted: string[] = []
  on('env.get', ($, e) => ({ value: env[e.name] }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('process.run', ($, e) => {
    if (e.argv[0] !== 'aws') return ran('')
    if (e.argv[1] === 'configure') return configureGet(e.argv, ssoProfiles)
    logins.push([...e.argv])
    return hangLogin ? (new Promise(() => undefined) as never) : ran('')
  })
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('tool.call', () => ({ result: { stdout, stderr, interrupted: false } }) as never)
  return { clock, logins, submitted }
}

/** Bash が時間切れ・中断で終わった結果を返し、aws の実行を拾う。sts は stsResult を返す。 */
function endedEngine(on: On, ended: Record<string, unknown>, stsResult: { ok: boolean; stderr: string }) {
  const clock = mock.clock(on)
  stubEngine(on)
  const calls: string[][] = []
  on('env.get', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('process.run', ($, e) => {
    if (e.argv[0] !== 'aws') return ran('')
    if (e.argv[1] === 'configure') return configureGet(e.argv, [])
    calls.push([...e.argv])
    return e.argv.includes('sts') ? ran('', stsResult.ok ? 0 : 255, stsResult.stderr) : ran('')
  })
  on('prompt.submit', ($, e) => ({ text: e.text }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, ...ended } }) as never)
  return { clock, calls }
}

const bash = async ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)

describe('aws のセッション切れ', () => {
  test('profile の login を裏で起動し、終わったら次の入力でやり直しを届ける', async ($, on) => {
    const { clock, logins, submitted } = awsEngine(on, EXPIRED)
    const result = await bash($, 'aws --profile acme-dev logs tail /ecs/x')
    expect(result.context?.join('\n')).toContain('aws --profile acme-dev login')
    await clock.advance(1)
    await clock.settle()
    expect(logins).toEqual([['aws', '--profile', 'acme-dev', 'login']])
    expect(submitted[0]).toContain('ログインが終わった')
  })

  for (const command of [
    'P=acme-dev; aws ec2 describe-key-pairs --profile $P',
    'export P="acme-dev" && aws --profile "${P}" s3 ls',
    'P=acme-other; P=acme-dev; aws --profile=$P s3 ls',
  ]) {
    test(`同じコマンドで代入した変数の profile も login を起動する: ${command}`, async ($, on) => {
      const { clock, logins } = awsEngine(on, EXPIRED)
      expect((await bash($, command)).context?.join('\n')).toContain('裏で起動した')
      await clock.advance(1)
      await clock.settle()
      expect(logins).toEqual([['aws', '--profile', 'acme-dev', 'login']])
    })
  }

  for (const command of [
    'aws --profile $P s3 ls; P=acme-dev',
    'E=acme-dev; aws --profile ${E}-sub s3 ls',
    'P=acme-dev; P=$TARGET; aws --profile $P s3 ls',
    'P=acme-dev; P="acme-$STAGE"; aws --profile "$P" s3 ls',
  ]) {
    test(`profile 名と決まらない変数には何もしない: ${command}`, async ($, on) => {
      const { clock, logins } = awsEngine(on, EXPIRED)
      expect((await bash($, command)).context).toBeUndefined()
      await clock.advance(1)
      expect(logins).toEqual([])
    })
  }

  test('sso_session を持つ profile は aws sso login を起動する', async ($, on) => {
    const { clock, logins } = awsEngine(on, EXPIRED, {}, '', false, ['acme-sso'])
    const result = await bash($, 'aws --profile acme-sso logs tail /ecs/x')
    expect(result.context?.join('\n')).toContain('`aws --profile acme-sso sso login` を裏で起動した')
    await clock.advance(1)
    await clock.settle()
    expect(logins).toEqual([['aws', '--profile', 'acme-sso', 'sso', 'login']])
  })

  test('同じ sso_session の login が動いている間は、別の profile でも二重に起動せず、Bash の aws sso login も止める', async ($, on) => {
    const { clock, logins } = awsEngine(on, EXPIRED, {}, '', true, ['acme-sso', 'acme-sso-stg'])
    await bash($, 'aws --profile acme-sso s3 ls')
    expect((await bash($, 'aws --profile acme-sso-stg s3 ls')).context?.join('\n')).toContain('既に裏で動いている')
    for (const command of ['aws --profile acme-sso-stg sso login', 'aws sso login --profile acme-sso-stg']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, expect.stringContaining('二重に起動するな')])
    }
    for (const command of ['aws --profile acme-dev login', 'aws --profile acme-dev sso login']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, undefined])
    }
    await clock.advance(1)
    expect(logins).toEqual([['aws', '--profile', 'acme-sso', 'sso', 'login']])
  })

  test('login が動いている間は二重に起動しない', async ($, on) => {
    awsEngine(on, EXPIRED)
    await bash($, 'aws --profile acme-dev s3 ls')
    const second = await bash($, 'AWS_PROFILE=acme-dev aws s3 ls')
    expect(second.context?.join('\n')).toContain('既に裏で動いている')
  })

  test('無人実行では login を起動しない', async ($, on) => {
    const { clock, logins } = awsEngine(on, EXPIRED, { NT_UNATTENDED: '1' })
    const result = await bash($, 'aws --profile acme-dev s3 ls')
    await clock.advance(1)
    await clock.settle()
    expect(result.context?.join('\n')).toContain('無人実行')
    expect(logins).toEqual([])
  })

  test('セッション切れでない失敗・aws 以外・login 自体には何もしない', async ($, on) => {
    const { clock, logins } = awsEngine(on, EXPIRED)
    for (const command of ['grep "Token has expired" app.log', 'aws sso login --profile acme-dev', 'aws login --profile acme-dev']) {
      expect([command, (await bash($, command)).context]).toEqual([command, undefined])
    }
    await clock.advance(1)
    await clock.settle()
    expect(logins).toEqual([])
  })

  test('aws 以外のコマンドも、profile を指定して aws-sdk が SSO 切れで失敗したら login を起動する', async ($, on) => {
    const { clock, logins } = awsEngine(on, '', {}, SDK_SSO_EXPIRED, false, ['acme-sso'])
    expect((await bash($, 'npx cdk diff --profile acme-sso dev/S3')).context?.join('\n')).toContain('`aws --profile acme-sso sso login` を裏で起動した')
    await clock.advance(1)
    await clock.settle()
    expect(logins).toEqual([['aws', '--profile', 'acme-sso', 'sso', 'login']])
  })

  for (const [name, command, stdout] of [
    ['profile の指定が無い', 'npx cdk diff dev/S3', SDK_SSO_EXPIRED],
    ['aws-sdk の SSO 切れでない', 'npx cdk diff --profile acme-sso dev/S3', EXPIRED],
    ['SSO 切れの文言がログの本文・grep の結果の中にしか無い', 'AWS_PROFILE=acme-sso rg -n "SSO Token refresh failed" node_modules/aws-sdk', `node_modules/aws-sdk/lib/token/sso_token_provider.js:44:      'SSOTokenProviderFailure: SSO Token refresh failed'\napp: SSOTokenProviderFailure: SSO Token refresh failed\n`],
  ] as const) {
    test(`aws 以外のコマンドで${name}ときは何もしない`, async ($, on) => {
      const { clock, logins } = awsEngine(on, '', {}, stdout, false, ['acme-sso'])
      expect((await bash($, command)).context).toBeUndefined()
      await clock.advance(1)
      await clock.settle()
      expect(logins).toEqual([])
    })
  }

  test('セッション切れでない aws の失敗には何もしない', async ($, on) => {
    awsEngine(on, 'An error occurred (AccessDenied)')
    expect((await bash($, 'aws --profile acme-dev s3 ls')).context).toBeUndefined()
  })

  test('成功した出力にセッション切れの文字列が入っていても起動しない', async ($, on) => {
    const { clock, logins } = awsEngine(on, '', {}, 'app: Your session has expired, please log in again')
    expect((await bash($, 'aws --profile acme-prd logs tail /ecs/app')).context).toBeUndefined()
    await clock.advance(1)
    await clock.settle()
    expect(logins).toEqual([])
  })

  test('stderr を stdout へ混ぜたコマンドは、stdout の aws CLI 自身のエラー行で起動する', async ($, on) => {
    const { clock, logins } = awsEngine(on, '', {}, 'aws: [ERROR]: Your session has expired. Please reauthenticate.\n')
    expect((await bash($, 'aws --profile acme-dev s3 ls 2>&1 | head')).context?.join('\n')).toContain('裏で起動した')
    await clock.advance(1)
    await clock.settle()
    expect(logins).toEqual([['aws', '--profile', 'acme-dev', 'login']])
  })

  test('stderr を混ぜても、stdout がログの本文の行なら起動しない', async ($, on) => {
    awsEngine(on, '', {}, 'app: Your session has expired, please log in again\n')
    expect((await bash($, 'aws --profile acme-prd logs tail /ecs/app 2>&1 | head')).context).toBeUndefined()
  })

  test('Bash が stderr を stdout にまとめて返すので、2>&1 の無いコマンドも stdout の aws CLI 自身のエラー行で起動する', async ($, on) => {
    const { clock, logins } = awsEngine(on, '', {}, `aws: [ERROR]: ${EXPIRED}\n\n\naws: [ERROR]: An error occurred (ParamValidation): argument --api-id: expected one argument\n`, false, ['acme-sso'])
    const command = `P=acme-sso; API=$(aws --profile $P apigatewayv2 get-apis --output text); echo "$API"; ID=$(echo "$API" | cut -f1); aws --profile $P apigatewayv2 get-integrations --api-id $ID | sed -E 's/x/y/'`
    expect((await bash($, command)).context?.join('\n')).toContain('`aws --profile acme-sso sso login` を裏で起動した')
    await clock.advance(1)
    await clock.settle()
    expect(logins).toEqual([['aws', '--profile', 'acme-sso', 'sso', 'login']])
  })

  test('2>&1 の無いコマンドでも、stdout がログの本文の行なら起動しない', async ($, on) => {
    awsEngine(on, '', {}, 'app: Your session has expired, please log in again\n')
    expect((await bash($, 'aws --profile acme-prd logs tail /ecs/app | head')).context).toBeUndefined()
  })

  for (const [name, ended] of [
    ['時間切れ', { timedOutAfterMs: 120_000, backgroundTaskId: 'b1' }],
    ['中断', { interrupted: true }],
  ] as const) {
    test(`${name}で sts もセッション切れなら login を起動する`, async ($, on) => {
      const { clock, calls } = endedEngine(on, ended, { ok: false, stderr: EXPIRED })
      expect((await bash($, 'aws --profile acme-dev s3 ls')).context?.join('\n')).toContain('裏で起動した')
      await clock.advance(1)
      await clock.settle()
      expect(calls).toEqual([
        ['aws', '--profile', 'acme-dev', 'sts', 'get-caller-identity'],
        ['aws', '--profile', 'acme-dev', 'login'],
      ])
    })
  }

  test('時間切れで sts が通れば、login を起動せずログインを頼ませない', async ($, on) => {
    const { clock, calls } = endedEngine(on, { timedOutAfterMs: 120_000, backgroundTaskId: 'b1' }, { ok: true, stderr: '' })
    const context = (await bash($, 'aws --profile acme-prd secretsmanager list-secrets')).context?.join('\n')
    expect(context).toContain('ログインは生きている')
    await clock.advance(1)
    await clock.settle()
    expect(calls).toEqual([['aws', '--profile', 'acme-prd', 'sts', 'get-caller-identity']])
  })

  test('時間切れで sts もセッション切れ以外で失敗したら、login を起動せずそのまま報告させる', async ($, on) => {
    const { clock, calls } = endedEngine(on, { timedOutAfterMs: 120_000, backgroundTaskId: 'b1' }, { ok: false, stderr: 'Connect timeout on endpoint URL' })
    const context = (await bash($, 'aws --profile acme-dev s3 ls')).context?.join('\n')
    expect(context).toContain('ログイン切れとは限らない')
    expect(context).toContain('Connect timeout on endpoint URL')
    await clock.advance(1)
    await clock.settle()
    expect(calls).toHaveLength(1)
  })

  test('時間切れのコマンドに profile が複数あれば、profile ごとに確かめる', async ($, on) => {
    const { calls } = endedEngine(on, { timedOutAfterMs: 120_000, backgroundTaskId: 'b1' }, { ok: true, stderr: '' })
    const result = await bash($, 'aws --profile acme-dev s3 ls && aws --profile acme-prd logs tail /ecs/x && aws --profile acme-dev s3 ls')
    expect(result.context?.filter(c => c.includes('ログインは生きている'))).toHaveLength(2)
    expect(calls).toEqual([
      ['aws', '--profile', 'acme-dev', 'sts', 'get-caller-identity'],
      ['aws', '--profile', 'acme-prd', 'sts', 'get-caller-identity'],
    ])
  })

  test('自分から裏に回しただけの aws には何もしない', async ($, on) => {
    const { calls } = endedEngine(on, { backgroundTaskId: 'b1' }, { ok: false, stderr: EXPIRED })
    expect((await bash($, 'aws --profile acme-dev logs tail /ecs/x --follow')).context).toBeUndefined()
    expect(calls).toEqual([])
  })

  test('aws 以外の時間切れには何もしない', async ($, on) => {
    const { calls } = endedEngine(on, { timedOutAfterMs: 120_000, backgroundTaskId: 'b1' }, { ok: false, stderr: EXPIRED })
    expect((await bash($, 'sleep 300')).context).toBeUndefined()
    expect(calls).toEqual([])
  })

  test('aws login --remote は止める', async ($, on) => {
    awsEngine(on, '')
    for (const command of ['aws --profile acme-dev login --remote', 'AWS_PROFILE=acme-dev aws --region ap-northeast-1 login --remote 2>&1 &', 'aws --debug --profile acme-dev login "--remote"']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, expect.stringContaining('--remote')])
    }
  })

  test('hook の login が動いている profile への aws login は止める', async ($, on) => {
    awsEngine(on, EXPIRED, {}, '', true)
    await bash($, 'aws --profile acme-dev s3 ls')
    for (const command of ['aws --profile acme-dev login', 'aws --profile "acme-dev" login', "AWS_PROFILE='acme-dev' aws login", 'aws sso login --profile acme-dev', 'aws --profile acme-dev sso login']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, expect.stringContaining('二重に起動するな')])
    }
  })

  test('hook の login が動いていない・別の profile・aws login / aws sso login 以外は止めない', async ($, on) => {
    awsEngine(on, EXPIRED, {}, '', true)
    expect((await bash($, 'aws --profile acme-dev login')).deny).toBeUndefined()
    expect((await bash($, 'aws sso login --profile acme-dev')).deny).toBeUndefined()
    await bash($, 'aws --profile acme-dev s3 ls')
    for (const command of ['aws --profile acme-prd login', 'aws sso login --profile acme-prd', 'aws --profile acme-dev sso list-accounts','grep "aws login --remote" notes.md', 'aws --profile acme-dev s3 ls s3://bucket/login']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, undefined])
    }
  })

  test('待つ上限を過ぎた login の記録は、動いていないものとして起動し直す', async ($, on) => {
    const { clock } = awsEngine(on, EXPIRED, {}, '', true)
    await bash($, 'aws --profile acme-dev s3 ls')
    await clock.advance(5 * 60_000)
    expect((await bash($, 'aws --profile acme-dev s3 ls')).context?.join('\n')).toContain('既に裏で動いている')
    await clock.advance(6 * 60_000)
    expect((await bash($, 'aws --profile acme-dev s3 ls')).context?.join('\n')).toContain('裏で起動した')
  })
})
