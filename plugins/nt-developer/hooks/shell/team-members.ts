export type Member = { login: string; display?: string; aliases?: string[] }
export type TeamMembers = {
  description?: string
  organization?: string
  last_synced?: string
  source?: string
  match_policy?: { case_sensitive?: boolean; fuzzy_priority?: string[]; ambiguous_resolution?: string }
  members: Member[]
  excluded: { offshore: string[] }
}

/** 社内メンバーとオフショアの GitHub の login の一覧。 */
export const TEAM_MEMBERS: TeamMembers = {
  description: '社内メンバーの GitHub login マッピング。/pr の --reviewer 引数で名前指定された時の解決に使う。',
  members: [
    { login: 'yamada-taro', display: '山田', aliases: ['山田', '山田さん', 'yamada', 'Yamada', 'yamada.taro', 'Yamada Taro'] },
    { login: 'sato-hanako', display: '佐藤', aliases: ['佐藤', '佐藤さん', 'sato', 'Sato', 'sato.hanako', 'Sato Hanako'] },
    { login: 'suzuki-ichiro', display: '鈴木', aliases: ['鈴木', '鈴木さん', 'suzuki', 'Suzuki', 'suzuki.ichiro', 'Suzuki Ichiro'] },
    { login: 'natsu240', display: 'natsu240', aliases: ['natsu240'] },
  ],
  excluded: { offshore: ['offshore-member'] },
}
