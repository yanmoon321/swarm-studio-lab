import { platform } from './data'
const custom = import.meta.glob(
  './public/characters/{claude,deepseek,gemini,gpt,qwen,grok,kimi,glm,nova}.png',
  {
    eager: true,
    import: 'default',
  },
)
const models = {
  gpt: 'GPT',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  qwen: 'Qwen',
  grok: 'Grok',
  kimi: 'Kimi',
  glm: 'GLM',
}
const colors = {
  gpt: '#b6edd6',
  claude: '#ffd7a7',
  deepseek: '#b5e2ff',
  gemini: '#e4d4ff',
  qwen: '#ffc9de',
  grok: '#ffbd9a',
  kimi: '#d8ceff',
  glm: '#d6e2fb',
  nova: '#ffe6bf',
}
function identify(model) {
  const s = (model || '').toLowerCase()
  if (/deep[-_ ]?seek/.test(s)) return 'deepseek'
  if (/claude|opus|haiku|sonnet/.test(s)) return 'claude'
  if (/grok|^xai$/.test(s)) return 'grok'
  if (/kimi|moonshot/.test(s)) return 'kimi'
  if (/glm|zhipu|^z[.-]?ai$/.test(s)) return 'glm'
  if (/gpt|codex|openai/.test(s)) return 'gpt'
  if (/gemini|^agy$|antigravity/.test(s)) return 'gemini'
  if (/qwen|tongyi/.test(s)) return 'qwen'
}
export function costume(m) {
  const id = identify(m.model) || identify(m.provider) || 'nova'
  const label = models[id] || m.model || platform(m.provider)
  const url = custom['./public/characters/' + id + '.png']
  return {
    ...m,
    art: !!url,
    kind: id,
    label,
    paint: { '--sheet': 'url("' + url + '")', '--tint': colors[id] },
  }
}
