/** 記録を積んだループ。メインのループでは agentId が無い。 */
export type RecordLoop = { agentId?: string }

/** typed は人がスラッシュコマンドで起動したもの。turn は起動したときのメインのループのターンの番号。 */
export type SkillRecord = RecordLoop & { skill: string; typed?: true; turn?: number }

export type ReadRecord = RecordLoop & { filePath: string }

/** Write・Edit・MultiEdit で書いたファイル。 */
export type WriteRecord = RecordLoop & { filePath: string }

/** answers は質問文から回答への対応。複数選択の回答はカンマ区切り。source は AskUserQuestion の `metadata.source`（決まった手順の質問の札）か、plan_confirm の確定の質問に付けた `plan-confirm`。turn は聞いたときのメインのループのターンの番号。 */
export type QuestionRecord = RecordLoop & { questions: string[]; answers: Record<string, string>; source?: string; turn?: number }

/** 社内横断検索で見つけた資料。keys は開いたかの照合に使う鍵、open はその資料を開く手段、secret は秘密の値がありそうで開かせない資料。 */
export type FoundDoc = { source: string; title: string; url: string; keys: string[]; open: string; snippet?: string; secret?: true }

/** 社内横断検索の1回分。turn は検索したときのメインのループのターンの番号、by は検索したのが Claude か質問の hook か。 */
export type SearchRecord = RecordLoop & { turn: number; by: 'claude' | 'hook'; keywords?: string[]; docs: FoundDoc[] }

export type GitOperation = {
  commit?: { sha: string; kind: 'committed' | 'amended' | 'cherry-picked'; branch?: string }
  push?: { branch: string }
  branch?: { ref: string; action: 'merged' | 'rebased' }
  pr?: {
    number: number
    url?: string
    action: 'created' | 'edited' | 'merged' | 'commented' | 'closed' | 'reopened' | 'ready' | 'draft' | 'auto-merge-enabled' | 'auto-merge-disabled'
  }
}

/** turn は実行したときのメインのループのターンの番号（`TurnRecord` の index）。 */
export type BashRecord = RecordLoop & { command: string; failed?: true; turn: number; gitOperation?: GitOperation }

/** メインのループで、人が最後に打った入力からの数え上げ。index は人が入力するたびに1つ進む。 */
export type TurnRecord = { index: number; prompt: string; webCalls: number; researched: boolean; agentCalls: number }

/** mod が開いた Orca 内蔵ブラウザのタブと、使い捨てのプロファイル。width・height は固定した画面サイズ。 */
export type BrowserTab = RecordLoop & { page: string; profile: string; width?: number; height?: number }

/** 続けて失敗した orca のブラウザ操作コマンドと、その回数。turn は数え始めたメインのループのターンの番号。 */
export type OrcaFailure = RecordLoop & { command: string; count: number; turn: number }

/** mod が起動した headless の Chrome のフォルダ。 */
export type HeadlessChrome = RecordLoop & { folder: string }

/** 記録した操作の対象の要素。Orca では role と name、headless の Chrome の手操作では CSS セレクタで持つ。 */
export type RecordedTarget = { role: string; name: string } | { selector: string }

/**
 * 記録したブラウザの操作1つ。do は orca のサブコマンドの名前で、flags はその `--名前` と値（値の無いフラグは null）。
 *
 * 要素を取るフラグ（`--element` 等）は flags に入れず targets に持つ。login は browser_login の引数、screenshot と録画の start は保存先のファイル名だけを持つ。
 */
export type RecordedStep =
  | { do: string; flags: Record<string, string | null>; targets?: Record<string, RecordedTarget> }
  | { do: 'login'; login: Record<string, string | boolean> }
  | { do: 'screenshot'; file: string; full?: boolean }
  | { do: 'video'; video: 'start'; file: string }
  | { do: 'video'; video: 'stop' }

/** browser_open か headless_chrome_start から始めた操作の記録。url は browser_open で開いた URL。 */
export type BrowserRecording = { start: { url?: string; width: number; height: number }; steps: RecordedStep[] }

/** 記録中のタブか Chrome。owner は page か Chrome のフォルダ。refs は直前の snapshot の要素、broken は記録できなかった操作。 */
export type RecordingState = RecordLoop & { owner: string; recording: BrowserRecording; refs?: Record<string, { role: string; name: string }>; broken?: string }

declare module 'claude-code' {
  interface PluginState {
    'nt-developer': {
      skills: SkillRecord[]
      reads: ReadRecord[]
      writes: WriteRecord[]
      questions: QuestionRecord[]
      bashCommands: BashRecord[]
      turn: TurnRecord
      browserTabs: BrowserTab[]
      headlessChromes: HeadlessChrome[]
      browserRecordings: RecordingState[]
      orcaFailures: OrcaFailure[]
      /** 裏で `aws login` / `aws sso login` を起動した profile・その `sso_session`・起動した時刻（ミリ秒）。 */
      awsLogins: { profile: string; session?: string; startedAt: number }[]
      /** URL の形をこの会話で知らせ済みのサービス。 */
      linkFormatsShown: string[]
      /** 一度止めて、2回目は通すコメント（ファイルパスとコメントの本文を改行でつないだもの）。 */
      commentApprovals: string[]
      /** 前のターンのモデル。切り替えを見比べる。 */
      lastModel: string
      /** artifact_preview が組み立てた HTML の SHA-256。公開してよい HTML の照合に使う。 */
      artifactBuilds: string[]
      /** 型から作った Artifact の URL。 */
      artifactTypedUrls: string[]
      /** 型から作った Artifact へ公開したフォルダ。 */
      artifactTypedRoots: string[]
      internalSearches: SearchRecord[]
      /** 開いた資料の鍵。 */
      openedDocs: string[]
      /** 理由を書いて開かずに済ませた資料の鍵。 */
      skippedDocs: string[]
      /** メインのループが deep_review_decide を呼んだか。 */
      deepReviewDecided: boolean
      /** 人が見ている起動か。session.start で書く。 */
      attended: boolean
    }
  }
}
