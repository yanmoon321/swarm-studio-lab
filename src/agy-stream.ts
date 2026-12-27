// One local Antigravity CLI turn. Only the final result may cross into
// delivery, session accounting or a report. Progress is never a receipt.
import { visit } from 'jsonc-parser'

export function agyDocument(text: string) {
  const keys: Set<string>[] = []
  const fail = (): never => { throw Error('Antigravity JSON 无效') }
  const enter = () => {
    if (keys.length >= 64) fail()
    keys.push(new Set())
  }
  const leave = () => { keys.pop() }
  visit(text, {
    onObjectBegin: enter, onObjectEnd: leave, onArrayBegin: enter, onArrayEnd: leave,
    onObjectProperty(key) {
      const current = keys.at(-1)
      if (!current || current.has(key)) return fail()
      current.add(key)
    },
    onError: fail,
  }, { disallowComments: true })
  return JSON.parse(text)
}

export function agyStream(prompt: string, args: readonly string[]) {
  const option = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined
  const expected = option('--conversation')
  const model = option('--model')
  const effort = option('--effort')
  const structured = args.includes('--json-schema')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = '', session = '', invalid = false
  let final: string | undefined
  const bad = (): never => { throw Error('Antigravity 流式回执无效或不完整') }
  function line(raw: string) {
    if (raw.length >= 1_000_000) bad()
    if (!raw.trim()) return
    if (final !== undefined) bad()
    const event = agyDocument(raw)
    if (event?.event === 'init') {
      const id = event.conversation_id, init = event.init
      if (session || typeof id !== 'string' || !id || (expected && expected !== id) ||
          init?.permission_mode !== 'request-review') bad()
      if (model && init.model !== model &&
          !(model === 'gemini-helium-low' && init.model === 'Gemini Helium (Low)')) bad()
      if (effort && init.effort !== undefined && init.effort !== effort) bad()
      session = id
      return
    }
    if (!session) bad()
    if (event?.event === 'step_update') {
      if (event.step_update?.conversation_id !== session) bad()
      return
    }
    const result = event?.result
    if (event?.event !== 'result' || result?.conversation_id !== session ||
        result.status !== 'SUCCESS' || !Number.isSafeInteger(result.num_turns) || result.num_turns < 1 ||
        (!expected && result.num_turns !== 1) ||
        (structured ? !result.structured_output : typeof result.response !== 'string')) bad()
    final = structured ? JSON.stringify(result) : result.response
  }
  function consume(text: string) {
    const parts = (pending + text).split('\n')
    pending = parts.pop()!
    if (pending.length >= 1_000_000) bad()
    for (const item of parts) line(item)
  }
  return {
    input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n',
    read(chunk: Buffer) {
      if (invalid) return
      try { consume(decoder.decode(chunk, { stream: true })) }
      catch { invalid = true; pending = ''; final = undefined }
    },
    finish(): string {
      if (invalid) return bad()
      try { line(pending + decoder.decode()) } catch { return bad() }
      return final ?? bad()
    },
  }
}
