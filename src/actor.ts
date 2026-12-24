// Read at invocation time. A foreground run must never impersonate its child.
export function workerId() {
  return process.env.AGENT_WORKFLOW_WORKER
}
export function workerEnv(id: string) {
  return { ...process.env, AGENT_WORKFLOW_WORKER: id }
}
export function childSession(i: any): boolean {
  return !!(
    i.agent_id ||
    i.subagent_id ||
    (i.rootConversationId && i.conversationId && i.rootConversationId !== i.conversationId)
  )
}
