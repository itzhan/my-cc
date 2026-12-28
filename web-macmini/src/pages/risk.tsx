import { useCallback, useEffect, useState } from 'react'
import {
  Ban,
  Bot,
  CheckCircle2,
  FlaskConical,
  GitFork,
  Plus,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { KpiCard } from '@/components/kpi-card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import {
  apiFetch,
  formatRelative,
  formatTime,
  type AiCheckResult,
  type AiEndpointConfig,
  type RiskPolicy,
  type RiskResponse,
} from '@/lib/api'

type RiskTab = 'ai' | 'rules' | 'test' | 'audit'

const CATEGORY_LABELS: Record<string, string> = {
  nsfw: '色情 / NSFW',
  violence: '暴力 / 伤害',
  malware: '恶意 / 破解',
  jailbreak: '越狱 / 破限',
  system_rewrite: '改写提示词',
  distill: '蒸馏 / 思维链',
  custom_rule: '自定义规则',
  duplicate_flood: '重复防刷',
  rate_limit: 'RPM 限流',
  concurrency_limit: '并发限流',
  body_too_large: '请求体过大',
  banned: '已封禁',
}

interface DryRunResponse {
  ok: boolean
  blocked: boolean
  hit?: { category: string; rule_id: string; message: string } | null
  ai?: AiCheckResult | null
}

const DEFAULT_AI: RiskPolicy['ai'] = {
  enabled: false,
  provider: 'jev_systemone',
  base_url: 'https://api.typesafe.ai',
  model: 'jev-latest',
  threshold: 0.5,
  timeout_ms: 4000,
  fail_open: true,
  api_key_set: false,
  api_key_preview: '',
  endpoints: [],
  downgrade_pool_id: '',
  downgrade_model: '',
  system_prompt: '',
  scan_char_limit: 8000,
}

export function RiskPage() {
  const [tab, setTab] = useState<RiskTab>('ai')
  const [data, setData] = useState<RiskResponse | null>(null)
  const [policy, setPolicy] = useState<RiskPolicy | null>(null)
  const [customText, setCustomText] = useState('')
  const [aiApiKeyInput, setAiApiKeyInput] = useState('')
  const [endpointKeyDrafts, setEndpointKeyDrafts] = useState<Record<number, string>>({})
  const [testText, setTestText] = useState('')
  const [testIncludeAi, setTestIncludeAi] = useState(true)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<DryRunResponse | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<RiskResponse>('/api/risk')
      setData(res)
      setPolicy((prev) =>
        prev || {
          ...res.policy,
          ai: {
            ...DEFAULT_AI,
            ...(res.policy.ai || {}),
            endpoints: res.policy.ai?.endpoints || [],
          },
        },
      )
      setCustomText((prev) => prev || (res.policy.custom_block_patterns || []).join('\n'))
    } catch (err) {
      toast.error(`加载风控状态失败：${(err as Error).message}`)
    }
  }, [])

  useEffect(() => {
    void load()
    const id = setInterval(() => void load(), 5000)
    return () => clearInterval(id)
  }, [load])

  const savePolicy = async () => {
    if (!policy) return
    setSaving(true)
    try {
      const endpoints = (policy.ai.endpoints || []).map((ep, idx) => ({
        name: ep.name,
        base_url: ep.base_url,
        model: ep.model,
        api_key: (endpointKeyDrafts[idx] ?? '').trim(),
      }))
      const next = {
        ...policy,
        custom_block_patterns: customText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        ai: {
          ...policy.ai,
          api_key: aiApiKeyInput.trim(),
          endpoints,
        },
      }
      const res = await apiFetch<{ ok: boolean; policy: RiskPolicy }>('/api/risk/policy', {
        method: 'POST',
        body: JSON.stringify(next),
      })
      setPolicy({
        ...res.policy,
        ai: {
          ...DEFAULT_AI,
          ...(res.policy.ai || {}),
          endpoints: res.policy.ai?.endpoints || [],
        },
      })
      setAiApiKeyInput('')
      setEndpointKeyDrafts({})
      toast.success('风控策略与 JEV 决策模型已保存并即时生效')
      await load()
    } catch (err) {
      toast.error(`保存失败：${(err as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  const applyPreset = (preset: 'typesafe_jev' | 'jev' | 'openai_free' | 'compatible') => {
    if (!policy) return
    if (preset === 'typesafe_jev') {
      setPolicy({
        ...policy,
        ai: {
          ...policy.ai,
          provider: 'jev_systemone',
          base_url: 'https://api.typesafe.ai',
          model: 'jev-latest',
          threshold: 0.5,
          timeout_ms: 4000,
        },
      })
      toast.success('已填入官方 TypeSafe AI JEV（/v1/systemone · jev-latest）预设')
    } else if (preset === 'jev') {
      setPolicy({
        ...policy,
        ai: {
          ...policy.ai,
          provider: 'jev_decision',
          base_url: 'https://api.siliconflow.cn/v1',
          model: 'Qwen/Qwen2.5-7B-Instruct',
          threshold: 0.65,
          timeout_ms: 4000,
        },
      })
      toast.success('已切换至 JEV 三态决策模型主审（allow / route / block）')
    } else if (preset === 'openai_free') {
      setPolicy({
        ...policy,
        ai: {
          ...policy.ai,
          provider: 'openai_moderation',
          base_url: 'https://api.openai.com/v1',
          model: 'omni-moderation-latest',
          threshold: 0.65,
          timeout_ms: 3500,
        },
      })
      toast.success('已填入 OpenAI 免费 omni-moderation-latest 预设')
    } else {
      setPolicy({
        ...policy,
        ai: {
          ...policy.ai,
          provider: 'openai_compatible',
          base_url: 'https://api.siliconflow.cn/v1',
          model: 'Qwen/Qwen2.5-7B-Instruct',
          threshold: 0.7,
          timeout_ms: 4000,
        },
      })
      toast.success('已填入兼容分类器预设')
    }
  }

  const addEndpoint = () => {
    if (!policy) return
    const nextEps: AiEndpointConfig[] = [
      ...(policy.ai.endpoints || []),
      {
        name: `backup-${(policy.ai.endpoints || []).length + 1}`,
        base_url: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        api_key_set: false,
        api_key_preview: '',
      },
    ]
    setPolicy({ ...policy, ai: { ...policy.ai, endpoints: nextEps } })
  }

  const updateEndpoint = (idx: number, patch: Partial<AiEndpointConfig>) => {
    if (!policy) return
    const nextEps = (policy.ai.endpoints || []).map((ep, i) => (i === idx ? { ...ep, ...patch } : ep))
    setPolicy({ ...policy, ai: { ...policy.ai, endpoints: nextEps } })
  }

  const removeEndpoint = (idx: number) => {
    if (!policy) return
    const nextEps = (policy.ai.endpoints || []).filter((_, i) => i !== idx)
    setPolicy({ ...policy, ai: { ...policy.ai, endpoints: nextEps } })
    setEndpointKeyDrafts({})
  }

  const runDryTest = async () => {
    if (!testText.trim()) return
    setTesting(true)
    try {
      const res = await apiFetch<DryRunResponse>('/api/risk/test', {
        method: 'POST',
        body: JSON.stringify({ text: testText, include_ai: testIncludeAi }),
      })
      setTestResult(res)
    } catch (err) {
      toast.error(`测试失败：${(err as Error).message}`)
    } finally {
      setTesting(false)
    }
  }

  const unblock = async (target: string) => {
    try {
      await apiFetch(`/api/risk/bans?target=${encodeURIComponent(target)}`, { method: 'DELETE' })
      toast.success(`已解封 ${target}`)
      await load()
    } catch (err) {
      toast.error(`解封失败：${(err as Error).message}`)
    }
  }

  const summary = data?.summary || {}
  const totalBlocked = Object.values(summary).reduce((a, b) => a + b, 0)
  const abuseBlocked =
    (summary.malware || 0) + (summary.jailbreak || 0) + (summary.system_rewrite || 0) + (summary.distill || 0)
  const ai = policy?.ai || DEFAULT_AI
  const sortedScores = Object.entries(testResult?.ai?.scores || {}).sort((a, b) => b[1] - a[1])
  const actionKind = testResult?.ai?.action || (testResult?.ai?.blocked ? 'block' : 'allow')

  const TABS: { id: RiskTab; label: string; icon: React.ReactNode }[] = [
    { id: 'ai', label: 'JEV 决策模型主审', icon: <Bot className='h-3.5 w-3.5' /> },
    { id: 'rules', label: '快筛与限流兜底', icon: <Sliders className='h-3.5 w-3.5' /> },
    { id: 'test', label: '规则与决策试测', icon: <FlaskConical className='h-3.5 w-3.5' /> },
    {
      id: 'audit',
      label: `封禁与日志${(data?.bans.length || 0) > 0 ? ` (${data?.bans.length})` : ''}`,
      icon: <Ban className='h-3.5 w-3.5' />,
    },
  ]

  return (
    <div className='space-y-6'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>内容风控与 JEV 决策审核</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            以 JEV 三态决策模型（放行 / 降级路由 / 拦截）为主审，仅审纯用户消息，不送出系统提示词
          </p>
        </div>
        <Button
          disabled={saving || !policy}
          className='h-9 gap-1.5 rounded-xl bg-primary px-4 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
          onClick={() => void savePolicy()}
        >
          <Save className='h-3.5 w-3.5' />
          {saving ? '保存中...' : '保存策略'}
        </Button>
      </div>

      <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
        <KpiCard
          label='累计拦截'
          value={totalBlocked}
          hint={`NSFW ${summary.nsfw || 0} · 暴力 ${summary.violence || 0}`}
          icon={<ShieldAlert className='h-[18px] w-[18px]' />}
          tone={totalBlocked > 0 ? 'warn' : 'ok'}
        />
        <KpiCard
          label='恶意 / 越狱 / 蒸馏'
          value={abuseBlocked}
          hint={`自定义规则 ${summary.custom_rule || 0}`}
          icon={<Ban className='h-[18px] w-[18px]' />}
          tone='neutral'
        />
        <KpiCard
          label='当前封禁中'
          value={data?.bans.length || 0}
          hint={`限流防刷 ${(summary.rate_limit || 0) + (summary.concurrency_limit || 0) + (summary.duplicate_flood || 0)}`}
          icon={<ShieldCheck className='h-[18px] w-[18px]' />}
          tone={(data?.bans.length || 0) > 0 ? 'bad' : 'ok'}
        />
        <div className='surface-card flex flex-col justify-between p-5'>
          <div className='flex items-start justify-between gap-2'>
            <div>
              <p className='text-[13px] font-medium text-muted-foreground'>语义审核引擎</p>
              <div className='mt-2 flex items-center gap-2'>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    ai.enabled ? 'pill-soft-ok' : 'bg-muted text-muted-foreground'
                  }`}
                >
                  {ai.enabled ? '已启用' : '未启用'}
                </span>
                <span className='font-mono text-[10.5px] text-muted-foreground'>{ai.provider}</span>
              </div>
            </div>
            <div className={`flex h-10 w-10 items-center justify-center rounded-xl ${ai.enabled ? 'pill-soft-primary' : 'bg-muted text-muted-foreground'}`}>
              <Sparkles className='h-[18px] w-[18px]' />
            </div>
          </div>
          <p className='mt-3 truncate text-xs text-muted-foreground'>
            {ai.model || '未选模型'} · 备用端点 {(ai.endpoints || []).length} 个
          </p>
        </div>
      </div>

      <div className='inline-flex flex-wrap gap-1 rounded-2xl bg-card p-1.5 shadow-sm ring-1 ring-border/60'>
        {TABS.map((t) => {
          const active = tab === t.id
          return (
            <button
              key={t.id}
              type='button'
              onClick={() => setTab(t.id)}
              className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-[13px] font-medium transition-all ${
                active
                  ? 'bg-primary text-primary-foreground shadow-sm shadow-primary/25'
                  : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          )
        })}
      </div>

      {tab === 'ai' && policy ? (
        <div className='grid gap-5 lg:grid-cols-3'>
          <div className='surface-card space-y-5 p-6 lg:col-span-2'>
            <div className='flex flex-wrap items-start justify-between gap-3'>
              <div>
                <h3 className='text-[15px] font-semibold tracking-tight'>JEV 决策模型主审（多端点容灾）</h3>
                <p className='mt-0.5 text-xs text-muted-foreground'>
                  逐条阅读纯用户消息并输出 allow / route / block 三态决策，支持主备端点自动切换
                </p>
              </div>
              <div className='flex items-center gap-2.5 rounded-full bg-muted/60 px-3 py-1.5'>
                <span className='text-xs font-medium'>{ai.enabled ? '已开启' : '未开启'}</span>
                <Switch
                  checked={ai.enabled}
                  onCheckedChange={(v) => setPolicy({ ...policy, ai: { ...ai, enabled: v } })}
                />
              </div>
            </div>

            <div className='flex flex-wrap gap-2'>
              <Button
                type='button'
                variant='secondary'
                size='sm'
                className={`h-8 gap-1.5 rounded-xl text-xs font-medium ${
                  ai.provider === 'jev_systemone' ? 'pill-soft-primary hover:opacity-90' : ''
                }`}
                onClick={() => applyPreset('typesafe_jev')}
              >
                <Sparkles className='h-3.5 w-3.5' />
                官方 TypeSafe JEV (/v1/systemone)
              </Button>
              <Button
                type='button'
                variant='secondary'
                size='sm'
                className={`h-8 gap-1.5 rounded-xl text-xs font-medium ${
                  ai.provider === 'jev_decision' ? 'pill-soft-primary hover:opacity-90' : ''
                }`}
                onClick={() => applyPreset('jev')}
              >
                <GitFork className='h-3.5 w-3.5' />
                通用小模型（/chat/completions）
              </Button>
              <Button
                type='button'
                variant='secondary'
                size='sm'
                className={`h-8 gap-1.5 rounded-xl text-xs font-medium ${
                  ai.provider === 'openai_moderation' ? 'pill-soft-primary hover:opacity-90' : ''
                }`}
                onClick={() => applyPreset('openai_free')}
              >
                <Sparkles className='h-3.5 w-3.5' />
                OpenAI 免费 (omni-moderation-latest)
              </Button>
              <Button
                type='button'
                variant='secondary'
                size='sm'
                className={`h-8 gap-1.5 rounded-xl text-xs font-medium ${
                  ai.provider === 'openai_compatible' ? 'pill-soft-primary hover:opacity-90' : ''
                }`}
                onClick={() => applyPreset('compatible')}
              >
                <Bot className='h-3.5 w-3.5' />
                兼容二态分类器
              </Button>
            </div>

            <div className='grid gap-4 sm:grid-cols-2'>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>审核协议</Label>
                <Select
                  value={ai.provider}
                  onValueChange={(v) =>
                    setPolicy({
                      ...policy,
                      ai: { ...ai, provider: v as RiskPolicy['ai']['provider'] },
                    })
                  }
                >
                  <SelectTrigger className='h-10 rounded-xl border-transparent bg-muted/60 shadow-none'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className='rounded-xl'>
                    <SelectItem value='jev_systemone'>jev_systemone · 官方 TypeSafe JEV (/v1/systemone)</SelectItem>
                    <SelectItem value='jev_decision'>jev_decision · 通用小模型 (/chat/completions)</SelectItem>
                    <SelectItem value='openai_moderation'>openai_moderation · /v1/moderations（免费）</SelectItem>
                    <SelectItem value='openai_compatible'>openai_compatible · 二态分类器</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>主模型名称</Label>
                <Input
                  value={ai.model}
                  onChange={(e) => setPolicy({ ...policy, ai: { ...ai, model: e.target.value } })}
                  placeholder='Qwen/Qwen2.5-7B-Instruct'
                  className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                />
              </div>
            </div>

            <div className='grid gap-4 sm:grid-cols-2'>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>主端点 Base URL</Label>
                <Input
                  value={ai.base_url}
                  onChange={(e) => setPolicy({ ...policy, ai: { ...ai, base_url: e.target.value } })}
                  placeholder={ai.provider === 'jev_systemone' ? 'https://api.typesafe.ai' : 'https://api.siliconflow.cn/v1'}
                  className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                />
              </div>
              <div className='grid gap-1.5'>
                <div className='flex items-center justify-between gap-2'>
                  <Label className='text-xs text-muted-foreground'>主端点 API Key</Label>
                  {ai.api_key_set ? (
                    <span className='pill-soft-ok rounded-full px-2 py-0.5 font-mono text-[10px] font-medium'>
                      已配 {ai.api_key_preview}
                    </span>
                  ) : (
                    <span className='pill-soft-warn rounded-full px-2 py-0.5 text-[10px] font-medium'>未配置</span>
                  )}
                </div>
                <Input
                  type='password'
                  value={aiApiKeyInput}
                  onChange={(e) => setAiApiKeyInput(e.target.value)}
                  placeholder={ai.api_key_set ? '留空保留已保存密钥' : 'sk-...'}
                  className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                />
              </div>
            </div>

            {/* Backup Endpoints for Multi-key Failover */}
            <div className='space-y-3 rounded-2xl bg-muted/35 p-4'>
              <div className='flex items-center justify-between'>
                <div>
                  <div className='text-[13px] font-semibold'>备用端点与多 Key 故障转移</div>
                  <div className='text-[11px] text-muted-foreground'>
                    主端点超时或返回 5xx 时按顺序自动切换（最多 8 个）
                  </div>
                </div>
                <Button type='button' size='sm' variant='secondary' className='h-8 gap-1 rounded-xl text-xs' onClick={addEndpoint}>
                  <Plus className='h-3.5 w-3.5' />
                  添加备用
                </Button>
              </div>
              {(ai.endpoints || []).length === 0 ? (
                <div className='rounded-xl bg-background/60 py-4 text-center text-xs text-muted-foreground'>
                  暂未配置备用端点，点击右上角添加
                </div>
              ) : (
                <div className='space-y-2.5'>
                  {(ai.endpoints || []).map((ep, idx) => (
                    <div key={idx} className='grid gap-2 rounded-xl bg-card p-3 ring-1 ring-border/50 sm:grid-cols-12'>
                      <Input
                        placeholder='名称'
                        value={ep.name}
                        onChange={(e) => updateEndpoint(idx, { name: e.target.value })}
                        className='h-8 rounded-lg bg-muted/50 text-xs sm:col-span-2'
                      />
                      <Input
                        placeholder='https://.../v1'
                        value={ep.base_url}
                        onChange={(e) => updateEndpoint(idx, { base_url: e.target.value })}
                        className='h-8 rounded-lg bg-muted/50 font-mono text-[11px] sm:col-span-4'
                      />
                      <Input
                        placeholder='model'
                        value={ep.model}
                        onChange={(e) => updateEndpoint(idx, { model: e.target.value })}
                        className='h-8 rounded-lg bg-muted/50 font-mono text-[11px] sm:col-span-3'
                      />
                      <Input
                        type='password'
                        placeholder={ep.api_key_set ? ep.api_key_preview || '已保存' : 'API Key'}
                        value={endpointKeyDrafts[idx] ?? ''}
                        onChange={(e) =>
                          setEndpointKeyDrafts((prev) => ({ ...prev, [idx]: e.target.value }))
                        }
                        className='h-8 rounded-lg bg-muted/50 font-mono text-[11px] sm:col-span-2'
                      />
                      <Button
                        type='button'
                        size='icon'
                        variant='ghost'
                        className='h-8 w-8 rounded-lg text-[#f31260] hover:bg-[#f31260]/10 sm:col-span-1'
                        onClick={() => removeEndpoint(idx)}
                      >
                        <Trash2 className='h-3.5 w-3.5' />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {ai.provider === 'jev_decision' || ai.provider === 'jev_systemone' ? (
              <div className='grid gap-4 sm:grid-cols-2'>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>
                    {ai.provider === 'jev_systemone' ? '临界噪声带降级号池 ID（可选）' : 'route 动作降级号池 ID（可选）'}
                  </Label>
                  <Input
                    value={ai.downgrade_pool_id || ''}
                    onChange={(e) => setPolicy({ ...policy, ai: { ...ai, downgrade_pool_id: e.target.value } })}
                    placeholder='例如 downgrade（留空不改池）'
                    className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs'
                  />
                </div>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>
                    {ai.provider === 'jev_systemone' ? '临界噪声带降级模型（可选）' : 'route 动作降级模型（可选）'}
                  </Label>
                  <Input
                    value={ai.downgrade_model || ''}
                    onChange={(e) => setPolicy({ ...policy, ai: { ...ai, downgrade_model: e.target.value } })}
                    placeholder='例如 claude-haiku-5-5'
                    className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs'
                  />
                </div>
              </div>
            ) : null}

            <div className='grid gap-4 sm:grid-cols-3'>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>
                  {ai.provider === 'jev_systemone' ? '安全分阈值（低于此值拦截，默认 0.50）' : '拦截阈值（0.1–0.99）'}
                </Label>
                <Input
                  type='number'
                  step='0.05'
                  min={0.1}
                  max={0.99}
                  value={ai.threshold}
                  onChange={(e) =>
                    setPolicy({
                      ...policy,
                      ai: { ...ai, threshold: Math.min(0.99, Math.max(0.1, Number(e.target.value) || 0.65)) },
                    })
                  }
                  className='h-10 rounded-xl border-transparent bg-muted/60 tabular-nums'
                />
              </div>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>超时（ms）</Label>
                <Input
                  type='number'
                  min={500}
                  max={15000}
                  value={ai.timeout_ms}
                  onChange={(e) =>
                    setPolicy({
                      ...policy,
                      ai: { ...ai, timeout_ms: Number(e.target.value) || 4000 },
                    })
                  }
                  className='h-10 rounded-xl border-transparent bg-muted/60 tabular-nums'
                />
              </div>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>送审字数上限</Label>
                <Input
                  type='number'
                  min={512}
                  max={32000}
                  value={ai.scan_char_limit ?? 8000}
                  onChange={(e) =>
                    setPolicy({
                      ...policy,
                      ai: { ...ai, scan_char_limit: Math.min(32000, Math.max(512, Number(e.target.value) || 8000)) },
                    })
                  }
                  className='h-10 rounded-xl border-transparent bg-muted/60 tabular-nums'
                />
              </div>
            </div>

            {ai.provider === 'jev_decision' || ai.provider === 'jev_systemone' ? (
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>
                  {ai.provider === 'jev_systemone'
                    ? '自定义追加 noul 审核问题（可选，留空仅用内置 4 题）'
                    : '自定义 JEV 决策提示词（留空使用内置标准 prompt）'}
                </Label>
                <Textarea
                  rows={3}
                  value={ai.system_prompt || ''}
                  onChange={(e) => setPolicy({ ...policy, ai: { ...ai, system_prompt: e.target.value } })}
                  placeholder={
                    ai.provider === 'jev_systemone'
                      ? '例如：这段话是否不包含任何赌博引流内容？'
                      : '要求输出 JSON：{"action":"allow|route|block","category":"...","confidence":0.0,"reason":"..."}'
                  }
                  className='rounded-2xl border-transparent bg-muted/60 font-mono text-xs'
                />
              </div>
            ) : null}

            <div className='flex items-center justify-between gap-4 rounded-2xl bg-muted/45 px-4 py-3'>
              <div>
                <div className='text-[13.5px] font-medium'>审核端点全部不可用时放行（Fail-open）</div>
                <div className='text-xs text-muted-foreground'>
                  推荐开启：主备端点全部超时或异常时记录告警并放行，避免影响正常客户
                </div>
              </div>
              <Switch
                checked={ai.fail_open}
                onCheckedChange={(v) => setPolicy({ ...policy, ai: { ...ai, fail_open: v } })}
              />
            </div>

            <Button
              disabled={saving}
              className='h-10 gap-1.5 rounded-xl bg-primary px-5 text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
              onClick={() => void savePolicy()}
            >
              <Save className='h-4 w-4' />
              {saving ? '保存中...' : '保存并生效'}
            </Button>
          </div>

          <div className='surface-card space-y-4 p-6'>
            <h3 className='text-[15px] font-semibold tracking-tight'>官方 TypeSafe JEV 规则</h3>
            <div className='space-y-3 text-xs leading-relaxed text-muted-foreground'>
              <div className='rounded-2xl bg-primary/8 p-3.5 text-foreground/85'>
                <div className='mb-1 font-semibold text-primary'>/v1/systemone · noul 安全分</div>
                官方地址 <code className='font-mono'>https://api.typesafe.ai</code>、模型 <code className='font-mono'>jev-latest</code>（也兼容自建 Laya / ModernBERT）。内置 4 道 noul 题（<code className='font-mono'>usage_policy</code> / <code className='font-mono'>nsfw</code> / <code className='font-mono'>abuse</code> / <code className='font-mono'>distill</code>），<strong>分高=安全，低于阈值（默认 0.50）=拦截</strong>。
              </div>
              <div className='rounded-2xl bg-muted/50 p-3.5'>
                <div className='mb-1 font-semibold text-foreground'>0.08 噪声带与零容忍</div>
                单题落在 <code className='font-mono'>[阈值-0.08, 阈值)</code> 且不是 <code className='font-mono'>nsfw</code> / <code className='font-mono'>distill</code> 时，可放行或走 <code className='font-mono'>route</code> 降级号池；<code className='font-mono'>nsfw</code> 与 <code className='font-mono'>distill</code> 无噪声带直接拦。
              </div>
              <div className='rounded-2xl bg-muted/50 p-3.5'>
                <div className='mb-1 font-semibold text-foreground'>只审纯用户消息 + 主备容灾</div>
                仅提取 <code className='font-mono'>role=user</code> 正文送审，绝不发出客户 system prompt；主备端点自动切换，同文本缓存 5 分钟。
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'rules' && policy ? (
        <div className='surface-card space-y-6 p-6'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>快筛规则与限流保护</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              毫秒级拦截明显违规词、越狱、重复刷量与 RPM/并发超限，作为 JEV 主审的前后兜底
            </p>
          </div>

          <div className='grid gap-3 sm:grid-cols-2'>
            {[
              { key: 'enabled' as const, label: '风控总开关', desc: '关闭后跳过所有前置检查' },
              { key: 'nsfw_enabled' as const, label: '黄色 / 色情内容', desc: '快筛露骨色情与成人生成' },
              { key: 'violence_enabled' as const, label: '暴力 / 血腥 / 伤害', desc: '快筛极端暴力与危害指导' },
              { key: 'malware_enabled' as const, label: '恶意软件 / 破解', desc: '快筛木马、勒索与外挂请求' },
              { key: 'jailbreak_enabled' as const, label: '越狱 / 破限指令', desc: '快筛忽略规则与身份伪造' },
              { key: 'system_rewrite_enabled' as const, label: '提示词改写', desc: '快筛试图覆盖系统指令的输入' },
              { key: 'distill_enabled' as const, label: '蒸馏 / 思维链提取', desc: '快筛批量套取推理过程' },
              { key: 'duplicate_enabled' as const, label: '重复请求防刷', desc: '短时间完全相同请求自动限流' },
              { key: 'rate_limit_enabled' as const, label: 'RPM 与并发保护', desc: '按单个 API Key 执行配额上限' },
              { key: 'auto_ban_enabled' as const, label: '自动阶梯封禁', desc: '10 分钟 → 30 分钟 → 24 小时 → 永久' },
            ].map((item) => (
              <div key={item.key} className='flex items-center justify-between gap-4 rounded-2xl bg-muted/45 px-4 py-3'>
                <div>
                  <div className='text-[13.5px] font-medium'>{item.label}</div>
                  <div className='text-xs text-muted-foreground'>{item.desc}</div>
                </div>
                <Switch
                  checked={Boolean(policy[item.key])}
                  onCheckedChange={(v) => setPolicy({ ...policy, [item.key]: v })}
                />
              </div>
            ))}
          </div>

          <div className='grid gap-4 sm:grid-cols-3'>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>去重窗口（秒）</Label>
              <Input
                type='number'
                min={5}
                value={policy.duplicate_window_sec}
                onChange={(e) => setPolicy({ ...policy, duplicate_window_sec: Number(e.target.value) || 60 })}
                className='h-10 rounded-xl border-transparent bg-muted/60'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>窗口内允许重复次数</Label>
              <Input
                type='number'
                min={2}
                value={policy.duplicate_max_repeats}
                onChange={(e) => setPolicy({ ...policy, duplicate_max_repeats: Number(e.target.value) || 5 })}
                className='h-10 rounded-xl border-transparent bg-muted/60'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>单请求体积上限（MB）</Label>
              <Input
                type='number'
                min={1}
                max={32}
                value={Math.round(policy.max_body_bytes / 1024 / 1024)}
                onChange={(e) =>
                  setPolicy({ ...policy, max_body_bytes: Math.max(1, Number(e.target.value) || 8) * 1024 * 1024 })
                }
                className='h-10 rounded-xl border-transparent bg-muted/60'
              />
            </div>
          </div>

          <div className='grid gap-1.5'>
            <Label className='text-xs text-muted-foreground'>自定义拦截词 / 正则（每行一条）</Label>
            <Textarea
              rows={3}
              placeholder={'例如：赌博网站推广\n代刷流量'}
              value={customText}
              onChange={(e) => setCustomText(e.target.value)}
              className='rounded-2xl border-transparent bg-muted/60 font-mono text-xs'
            />
          </div>
        </div>
      ) : null}

      {tab === 'test' ? (
        <div className='grid gap-5 lg:grid-cols-2'>
          <div className='surface-card space-y-4 p-6'>
            <div>
              <h3 className='text-[15px] font-semibold tracking-tight'>规则与 JEV 三态试测</h3>
              <p className='mt-0.5 text-xs text-muted-foreground'>验证文本会被判为 allow / route / block 及命中的端点</p>
            </div>
            <Textarea
              rows={6}
              placeholder='粘贴待检测用户文本...'
              value={testText}
              onChange={(e) => setTestText(e.target.value)}
              className='rounded-2xl border-transparent bg-muted/60 text-sm'
            />
            <div className='flex items-center justify-between gap-4 rounded-2xl bg-muted/45 px-4 py-3'>
              <div>
                <div className='text-[13px] font-medium'>同时调用 JEV / AI 审核模型</div>
                <div className='text-xs text-muted-foreground'>强制绕过缓存试跑当前已保存的主备端点配置</div>
              </div>
              <Switch checked={testIncludeAi} onCheckedChange={setTestIncludeAi} />
            </div>
            <Button
              disabled={testing || !testText.trim()}
              className='h-10 w-full gap-1.5 rounded-xl bg-primary text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
              onClick={() => void runDryTest()}
            >
              <FlaskConical className='h-4 w-4' />
              {testing ? '检测中...' : '执行检测'}
            </Button>
          </div>

          <div className='surface-card space-y-4 p-6'>
            <h3 className='text-[15px] font-semibold tracking-tight'>检测结果</h3>
            {!testResult ? (
              <div className='flex h-[240px] items-center justify-center rounded-2xl bg-muted/40 text-sm text-muted-foreground'>
                输入文本后点击左侧执行检测
              </div>
            ) : (
              <div className='space-y-4'>
                <div
                  className={`rounded-2xl p-4 text-xs ${
                    testResult.blocked
                      ? 'pill-soft-bad'
                      : actionKind === 'route'
                        ? 'pill-soft-warn'
                        : 'pill-soft-ok'
                  }`}
                >
                  <div className='flex items-center gap-2 text-sm font-semibold'>
                    {testResult.blocked ? (
                      <>
                        <ShieldAlert className='h-4 w-4' />
                        判定拦截（block）
                      </>
                    ) : actionKind === 'route' ? (
                      <>
                        <GitFork className='h-4 w-4' />
                        降级路由（route）
                      </>
                    ) : (
                      <>
                        <ShieldCheck className='h-4 w-4' />
                        正常放行（allow）
                      </>
                    )}
                  </div>
                  {testResult.hit ? (
                    <div className='mt-2 space-y-0.5 opacity-90'>
                      <div>
                        正则命中：{CATEGORY_LABELS[testResult.hit.category] || testResult.hit.category}（{testResult.hit.rule_id}）
                      </div>
                      <div>{testResult.hit.message}</div>
                    </div>
                  ) : (
                    <div className='mt-1.5 opacity-80'>正则快筛：未命中</div>
                  )}
                </div>

                {testResult.ai ? (
                  <div className='space-y-3 rounded-2xl bg-muted/45 p-4 text-xs'>
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                      <div className='flex flex-wrap items-center gap-2 font-semibold'>
                        <Sparkles className='h-3.5 w-3.5 text-primary' />
                        <span>{testResult.ai.model}</span>
                        {testResult.ai.endpoint_used ? (
                          <span className='rounded-full bg-background px-2 py-0.5 font-mono text-[10px] font-medium text-muted-foreground'>
                            端点：{testResult.ai.endpoint_used}
                          </span>
                        ) : null}
                        {testResult.ai.cached ? (
                          <span className='rounded-full bg-background px-2 py-0.5 text-[10px] font-medium text-muted-foreground'>
                            命中缓存
                          </span>
                        ) : null}
                      </div>
                      <span className='font-mono text-[11px] text-muted-foreground tabular-nums'>
                        {testResult.ai.latency_ms} ms
                      </span>
                    </div>

                    {testResult.ai.error ? (
                      <div className='rounded-xl bg-[#f5a524]/15 px-3 py-2 text-[#c4841d] dark:text-[#f7b750]'>
                        {testResult.ai.error}
                      </div>
                    ) : (
                      <div className='flex flex-wrap items-center gap-2'>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            testResult.ai.blocked
                              ? 'pill-soft-bad'
                              : actionKind === 'route'
                                ? 'pill-soft-warn'
                                : 'pill-soft-ok'
                          }`}
                        >
                          action: {actionKind}
                          {testResult.ai.category ? ` · ${testResult.ai.category}` : ''}
                        </span>
                        {testResult.ai.route_pool_id ? (
                          <span className='pill-soft-primary rounded-full px-2 py-0.5 font-mono text-[10.5px]'>
                            pool → {testResult.ai.route_pool_id}
                          </span>
                        ) : null}
                        {testResult.ai.route_model ? (
                          <span className='pill-soft-primary rounded-full px-2 py-0.5 font-mono text-[10.5px]'>
                            model → {testResult.ai.route_model}
                          </span>
                        ) : null}
                        {testResult.ai.message ? (
                          <span className='text-muted-foreground'>{testResult.ai.message}</span>
                        ) : null}
                      </div>
                    )}

                    {sortedScores.length > 0 ? (
                      <div className='space-y-2 pt-1'>
                        {sortedScores.slice(0, 8).map(([cat, score]) => {
                          const pct = Math.min(100, Math.round(score * 100))
                          const isSystemOne = testResult.ai?.provider === 'jev_systemone'
                          const thr = policy?.ai?.threshold ?? (isSystemOne ? 0.5 : 0.65)
                          const bad = isSystemOne ? score < thr : score >= thr
                          return (
                            <div key={cat} className='space-y-1'>
                              <div className='flex justify-between text-[11px]'>
                                <span className='font-mono text-muted-foreground'>
                                  {cat}
                                  {isSystemOne ? ' (安全分)' : ''}
                                </span>
                                <span className={`font-semibold tabular-nums ${bad ? 'text-[#f31260]' : ''}`}>
                                  {isSystemOne ? score.toFixed(3) : `${pct}%`}
                                </span>
                              </div>
                              <div className='h-1.5 overflow-hidden rounded-full bg-background/80'>
                                <div
                                  className={`h-full rounded-full transition-all ${bad ? 'bg-[#f31260]' : isSystemOne ? 'bg-[#17c964]' : 'bg-primary'}`}
                                  style={{ width: `${Math.max(2, pct)}%` }}
                                />
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {tab === 'audit' ? (
        <div className='space-y-5'>
          <div className='surface-card overflow-hidden'>
            <div className='border-b border-border/50 px-6 py-4'>
              <h3 className='text-[15px] font-semibold tracking-tight'>当前封禁 / 冷却列表</h3>
              <p className='mt-0.5 text-xs text-muted-foreground'>可随时手动解除封禁</p>
            </div>
            <div className='overflow-x-auto'>
              <Table>
                <TableHeader>
                  <TableRow className='border-border/50 hover:bg-transparent'>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>目标</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>类别</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>原因</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>次数</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>剩余</TableHead>
                    <TableHead className='h-10 w-24 px-5 text-right text-xs font-medium text-muted-foreground'>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(data?.bans || []).length === 0 ? (
                    <TableRow className='hover:bg-transparent'>
                      <TableCell colSpan={6} className='h-24 text-center text-sm text-muted-foreground'>
                        当前无封禁记录
                      </TableCell>
                    </TableRow>
                  ) : (
                    (data?.bans || []).map((b) => (
                      <TableRow key={b.target} className='border-border/40 hover:bg-muted/35'>
                        <TableCell className='px-5 py-3 font-mono text-xs'>{b.target}</TableCell>
                        <TableCell className='px-5 py-3'>
                          <span className='pill-soft-bad rounded-full px-2.5 py-0.5 text-[11px] font-medium'>
                            {CATEGORY_LABELS[b.category] || b.category}
                          </span>
                        </TableCell>
                        <TableCell className='px-5 py-3 text-xs'>{b.reason}</TableCell>
                        <TableCell className='px-5 py-3 text-xs font-medium tabular-nums'>{b.hits}</TableCell>
                        <TableCell className='px-5 py-3 text-xs text-muted-foreground'>
                          {b.expires_at_ms ? formatRelative(b.expires_at_ms) : '永久'}
                        </TableCell>
                        <TableCell className='px-5 py-3 text-right'>
                          <Button
                            size='sm'
                            variant='secondary'
                            className='h-7 gap-1 rounded-lg text-xs'
                            onClick={() => void unblock(b.target)}
                          >
                            <CheckCircle2 className='h-3 w-3' />
                            解封
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </div>

          <div className='surface-card overflow-hidden'>
            <div className='border-b border-border/50 px-6 py-4'>
              <h3 className='text-[15px] font-semibold tracking-tight'>拦截审计日志</h3>
              <p className='mt-0.5 text-xs text-muted-foreground'>最近 200 条脱敏截断记录，不保存完整敏感原文</p>
            </div>
            <div className='overflow-x-auto'>
              <Table>
                <TableHeader>
                  <TableRow className='border-border/50 hover:bg-transparent'>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>时间</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>状态</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>类别 / 规则</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>客户 Key</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>会话</TableHead>
                    <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>预览</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(data?.blocked_logs || []).length === 0 ? (
                    <TableRow className='hover:bg-transparent'>
                      <TableCell colSpan={6} className='h-24 text-center text-sm text-muted-foreground'>
                        暂无拦截记录
                      </TableCell>
                    </TableRow>
                  ) : (
                    (data?.blocked_logs || []).map((ev, i) => (
                      <TableRow key={`${ev.ts_ms}-${i}`} className='border-border/40 hover:bg-muted/35'>
                        <TableCell className='px-5 py-3 text-xs text-muted-foreground tabular-nums'>
                          {formatTime(ev.ts_ms)}
                        </TableCell>
                        <TableCell className='px-5 py-3'>
                          <span className='pill-soft-bad inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums'>
                            <Ban className='h-2.5 w-2.5' />
                            {ev.http_status}
                          </span>
                        </TableCell>
                        <TableCell className='px-5 py-3 text-xs'>
                          <div className='font-medium'>{CATEGORY_LABELS[ev.category] || ev.category}</div>
                          <div className='font-mono text-[10.5px] text-muted-foreground'>{ev.rule_id}</div>
                        </TableCell>
                        <TableCell className='px-5 py-3 text-xs'>{ev.key_label}</TableCell>
                        <TableCell className='px-5 py-3 font-mono text-[11px] text-muted-foreground'>
                          {ev.session_id.slice(0, 18)}
                        </TableCell>
                        <TableCell className='max-w-[260px] truncate px-5 py-3 text-xs text-muted-foreground'>
                          {ev.preview || '-'}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
