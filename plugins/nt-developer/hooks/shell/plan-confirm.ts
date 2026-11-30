/** plan_confirm が `$.ui.ask` で出している質問文。`$.ui.ask` の AskUserQuestion には metadata を付けられないので、質問文で見分ける。 */
let asking: string | undefined

/** plan_confirm が question を聞き始めた・聞き終えた（undefined）ことを残す。 */
export function setConfirming(question: string | undefined): void {
  asking = question
}

/** この AskUserQuestion が plan_confirm の出した確定の質問か。 */
export function isPlanConfirmAsk(e: { questions?: readonly { question: string }[] }): boolean {
  return asking !== undefined && e.questions?.[0]?.question === asking
}
