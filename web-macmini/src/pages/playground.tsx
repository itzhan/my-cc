import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, RefreshCw, Send, Square, Wrench, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { apiFetch, getToken, type ClusterModelInfo } from '@/lib/api'

interface ToolTrace {
  id: string
  name: string
  input: unknown
  result?: string
  isError?: boolean
}

interface ChatMsg {
  role: 'user' | 'assistant'
  text: string
  tools?: ToolTrace[]
  meta?: string
}

export function PlaygroundPage({
  initialModel,
  onAfterTurn,
}: {
  initialModel?: string | null
  onAfterTurn: () => void
}) {
  const [sessionId, setSessionId] = useState('playground-sdk-1')
  const [model, setModel] = useState(initialModel || 'claude-sonnet-5-6')
  const [models, setModels] = useState<ClusterModelInfo[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const [enableTools, setEnableTools] = useState(true)
  const [prompt, setPrompt] = useState('')
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [running, setRunning] = useState(false)
  const [officialUuid, setOfficialUuid] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (initialModel) setModel(initialModel)
  }, [initialModel])

  const loadModels = async (refresh = false) => {
    setLoadingModels(true)
    try {
      const res = await apiFetch<{ ok: boolean; models: ClusterModelInfo[] }>(
        refresh ? '/api/models/refresh' : '/api/models',
        refresh ? { method: 'POST' } : {},
      )
      const list = res.models || []
      setModels(list)
      if (refresh) toast.success(`已刷新 ${list.length} 个可用模型`)
      if (list.length > 0 && !initialModel) {
        setModel((cur) => {
          if (list.some((m) => m.id === cur || m.aliases.includes(cur))) return cur
          return list.find((m) => m.aliases.includes('sonnet'))?.id || list[0].id
        })
      }
    } catch (err) {
      if (refresh) toast.error(`刷新模型列表失败：${(err as Error).message}`)
    } finally {
      setLoadingModels(false)
    }
  }

  useEffect(() => {
    void loadModels(false)
  }, [])

  const send = async () => {
    const trimmed = prompt.trim()
    if (!trimmed || running) return
    setPrompt('')
    setMessages((prev) => [
      ...prev,
      { role: 'user', text: trimmed },
      { role: 'assistant', text: '', tools: [] },
    ])
    setRunning(true)

    const ctrl = new AbortController()
    abortRef.current = ctrl

    try {
      const res = await fetch('/api/chat/test', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-kin-internal-token': getToken(),
        },
        body: JSON.stringify({
          session_id: sessionId,
          model,
          prompt: trimmed,
          enable_tools: enableTools,
          stream: true,
        }),
        signal: ctrl.signal,
      })

      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err?.error?.message || `HTTP ${res.status}`)
      }

      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const blocks = buf.split('\n\n')
        buf = blocks.pop() || ''
        for (const block of blocks) {
          let ev = ''
          let data = ''
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim()
            else if (line.startsWith('data:')) data += line.slice(5).trim()
          }
          if (!data) continue
          const parsed = JSON.parse(data)
          if (ev === 'meta') {
            if (parsed.cli_session_uuid) setOfficialUuid(String(parsed.cli_session_uuid))
          } else if (ev === 'delta') {
            setMessages((prev) => {
              const copy = [...prev]
              const last = copy[copy.length - 1]
              if (last?.role === 'assistant') last.text += parsed.text || ''
              return copy
            })
          } else if (ev === 'tool_use') {
            setMessages((prev) => {
              const copy = [...prev]
              const last = copy[copy.length - 1]
              if (last?.role === 'assistant') {
                last.tools = [
                  ...(last.tools || []),
                  { id: parsed.id, name: parsed.name, input: parsed.input },
                ]
              }
              return copy
            })
          } else if (ev === 'tool_result') {
            setMessages((prev) => {
              const copy = [...prev]
              const last = copy[copy.length - 1]
              if (last?.role === 'assistant' && last.tools) {
                last.tools = last.tools.map((t) =>
                  t.id === parsed.tool_use_id
                    ? { ...t, result: parsed.content, isError: Boolean(parsed.is_error) }
                    : t,
                )
              }
              return copy
            })
          } else if (ev === 'done') {
            if (parsed.cli_session_uuid) setOfficialUuid(String(parsed.cli_session_uuid))
            setMessages((prev) => {
              const copy = [...prev]
              const last = copy[copy.length - 1]
              if (last?.role === 'assistant') {
                const u = parsed.usage || {}
                const uuidPart = parsed.cli_session_uuid
                  ? ` · UUID ${String(parsed.cli_session_uuid).slice(0, 8)}…`
                  : ''
                const cc = u.cache_creation_input_tokens ?? 0
                const ccPart = cc > 0 ? ` / +cache ${cc}` : ''
                last.meta = `${parsed.node_key}${uuidPart} · TTFT ${parsed.ttft_ms}ms · ${parsed.attempts} 次 · in ${u.input_tokens ?? 0} / out ${u.output_tokens ?? 0} / cache ${u.cache_read_input_tokens ?? 0}${ccPart}`
              }
              return copy
            })
          } else if (ev === 'error') {
            throw new Error(parsed?.error?.message || '上游返回错误')
          }
        }
      }
      onAfterTurn()
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        toast.error(`发送失败：${(err as Error).message}`)
        setMessages((prev) => {
          const copy = [...prev]
          const last = copy[copy.length - 1]
          if (last?.role === 'assistant' && !last.text) last.text = `错误：${(err as Error).message}`
          return copy
        })
      } else {
        toast.info('已中止当前流式请求')
      }
    } finally {
      abortRef.current = null
      setRunning(false)
    }
  }

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>对话测试</h2>
          <p className='mt-1 text-sm text-muted-foreground'>验证多轮粘性、缓存命中、工具回传与流式取消</p>
        </div>
        {officialUuid ? (
          <div className='flex items-center gap-2 text-xs text-muted-foreground'>
            <span>官方 UUID</span>
            <span className='pill-soft-primary rounded-full px-3 py-1 font-mono text-[11px] font-medium'>
              {officialUuid}
            </span>
          </div>
        ) : null}
      </div>

      <div className='surface-card space-y-5 p-6'>
        <div className='grid gap-3 sm:grid-cols-3'>
          <div className='grid gap-1.5'>
            <Label className='text-xs text-muted-foreground'>session_id</Label>
            <Input
              value={sessionId}
              onChange={(e) => {
                setSessionId(e.target.value)
                setOfficialUuid(null)
              }}
              className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
            />
          </div>
          <div className='grid gap-1.5'>
            <div className='flex items-center justify-between'>
              <Label className='text-xs text-muted-foreground'>model</Label>
              <button
                type='button'
                onClick={() => void loadModels(true)}
                className='inline-flex items-center gap-1 text-[11px] text-primary hover:opacity-80'
                title='从在线节点实时刷新模型列表'
              >
                <RefreshCw className={`h-3 w-3 ${loadingModels ? 'animate-spin' : ''}`} />
                刷新模型
              </button>
            </div>
            <Input
              list='cluster-model-options'
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
            />
            <datalist id='cluster-model-options'>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.display_name}
                </option>
              ))}
            </datalist>
          </div>
          <div className='flex items-end'>
            <div className='flex h-10 w-full items-center justify-between rounded-xl bg-muted/60 px-3.5'>
              <Label className='text-xs text-muted-foreground'>启用工具</Label>
              <Switch checked={enableTools} onCheckedChange={setEnableTools} />
            </div>
          </div>
        </div>
        {models.length > 0 ? (
          <div className='flex flex-wrap items-center gap-1.5'>
            <span className='mr-1 text-[11px] text-muted-foreground'>在线模型：</span>
            {models.map((m) => {
              const active = model === m.id
              return (
                <button
                  key={m.id}
                  type='button'
                  onClick={() => setModel(m.id)}
                  title={m.description || m.display_name}
                  className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] font-medium transition-colors ${
                    active ? 'pill-soft-primary' : 'bg-muted/70 text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {m.id}
                </button>
              )
            })}
          </div>
        ) : null}

        <div className='min-h-[320px] max-h-[460px] space-y-4 overflow-auto rounded-2xl bg-muted/35 p-5'>
          {messages.length === 0 ? (
            <div className='flex h-[260px] items-center justify-center text-sm text-muted-foreground'>
              输入任意消息开始测试实时转发与工具执行
            </div>
          ) : (
            messages.map((m, i) => (
              <div key={i} className={`flex flex-col gap-1.5 ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
                {m.tools && m.tools.length > 0 ? (
                  <div className='w-full max-w-[85%] space-y-2'>
                    {m.tools.map((t) => (
                      <div key={t.id} className='rounded-2xl bg-card p-3 text-xs shadow-sm ring-1 ring-border/50'>
                        <div className='flex items-center gap-1.5 font-semibold'>
                          <Wrench className='h-3.5 w-3.5 text-primary' />
                          <span>{t.name}</span>
                          {t.result !== undefined ? (
                            t.isError ? (
                              <XCircle className='ml-auto h-3.5 w-3.5 text-[#f31260]' />
                            ) : (
                              <CheckCircle2 className='ml-auto h-3.5 w-3.5 text-[#17c964]' />
                            )
                          ) : null}
                        </div>
                        <pre className='mt-2 max-h-24 overflow-auto rounded-xl bg-muted/60 p-2 font-mono text-[10.5px] text-muted-foreground'>
                          {JSON.stringify(t.input, null, 2)}
                        </pre>
                        {t.result !== undefined ? (
                          <pre className='mt-1.5 max-h-28 overflow-auto rounded-xl bg-muted/40 p-2 font-mono text-[10.5px]'>
                            {t.result || '(empty output)'}
                          </pre>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div
                  className={`max-w-[82%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap ${
                    m.role === 'user'
                      ? 'bg-primary text-primary-foreground shadow-sm shadow-primary/20'
                      : 'bg-card shadow-sm ring-1 ring-border/50'
                  }`}
                >
                  {m.text || (running && i === messages.length - 1 ? '思考中...' : '')}
                </div>
                {m.meta ? (
                  <span className='rounded-full bg-muted/70 px-2.5 py-0.5 text-[10.5px] text-muted-foreground tabular-nums'>
                    {m.meta}
                  </span>
                ) : null}
              </div>
            ))
          )}
        </div>

        <div className='flex gap-2.5'>
          <Textarea
            placeholder='输入消息（Enter 发送，Shift+Enter 换行）'
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
            className='min-h-[56px] rounded-2xl border-transparent bg-muted/60 text-sm focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
          />
          {running ? (
            <Button
              variant='destructive'
              className='h-auto rounded-2xl px-5 shadow-sm'
              onClick={() => abortRef.current?.abort()}
            >
              <Square className='h-4 w-4' />
            </Button>
          ) : (
            <Button
              className='h-auto rounded-2xl bg-primary px-5 text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
              onClick={() => void send()}
            >
              <Send className='h-4 w-4' />
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
