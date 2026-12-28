import { useCallback, useEffect, useState } from 'react'
import {
  Boxes,
  Check,
  Copy,
  Play,
  Plus,
  RotateCcw,
  Search,
  Server,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { apiFetch, type ClusterModelInfo } from '@/lib/api'

function fmtMtok(v: number | undefined): string {
  if (v == null || Number.isNaN(v)) return '-'
  if (v < 0.1) return `$${v.toFixed(3)}`
  return `$${v >= 1 ? v.toFixed(2) : v.toFixed(3)}`
}

/** Crisp Claude starburst mark rendered in the top-left corner of each Claude model card. */
function ClaudeIcon({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg
      viewBox='0 0 24 24'
      fill='currentColor'
      className={className}
      aria-hidden='true'
    >
      <path d='M12 2.2c.55 0 1 .45 1 1v4.45l3.15-3.15a1 1 0 1 1 1.41 1.41L14.41 9.06h4.45a1 1 0 1 1 0 2h-4.45l3.15 3.15a1 1 0 1 1-1.41 1.41L13 12.47v4.45a1 1 0 1 1-2 0v-4.45l-3.15 3.15a1 1 0 1 1-1.41-1.41l3.15-3.15H5.14a1 1 0 1 1 0-2h4.45L6.44 5.91A1 1 0 1 1 7.85 4.5L11 7.65V3.2c0-.55.45-1 1-1Z' />
      <circle cx='12' cy='10.06' r='1.4' opacity='0.15' />
    </svg>
  )
}

export function ModelsPage({
  onTestModel,
}: {
  onTestModel: (modelId: string) => void
}) {
  const [models, setModels] = useState<ClusterModelInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [resetting, setResetting] = useState(false)
  const [query, setQuery] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [newId, setNewId] = useState('')
  const [newDisplay, setNewDisplay] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newAliases, setNewAliases] = useState('')
  const [newFast, setNewFast] = useState(false)
  const [newThinking, setNewThinking] = useState(true)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await apiFetch<{ ok: boolean; models: ClusterModelInfo[] }>('/api/models')
      setModels(res.models || [])
    } catch (err) {
      toast.error(`加载模型列表失败：${(err as Error).message}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const copyId = async (id: string) => {
    await navigator.clipboard.writeText(id)
    setCopiedId(id)
    toast.success(`已复制模型 ID：${id}`)
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1600)
  }

  const addModel = async () => {
    const id = newId.trim()
    if (!id) {
      toast.error('请输入模型 ID')
      return
    }
    try {
      await apiFetch('/api/models', {
        method: 'POST',
        body: JSON.stringify({
          id,
          display_name: newDisplay.trim() || id,
          description: newDesc.trim(),
          aliases: newAliases
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          created_at: new Date().toISOString(),
          supports_effort: newThinking,
          supported_effort_levels: newThinking ? ['low', 'medium', 'high', 'xhigh', 'max'] : [],
          supports_adaptive_thinking: newThinking,
          supports_fast_mode: newFast,
          supports_auto_mode: newThinking,
          nodes: [],
        }),
      })
      toast.success(`已添加模型：${id}`)
      setAddOpen(false)
      setNewId('')
      setNewDisplay('')
      setNewDesc('')
      setNewAliases('')
      setNewFast(false)
      setNewThinking(true)
      await load()
    } catch (err) {
      toast.error(`添加失败：${(err as Error).message}`)
    }
  }

  const removeModel = async (id: string) => {
    try {
      await apiFetch(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' })
      toast.success(`已移除模型：${id}`)
      await load()
    } catch (err) {
      toast.error(`移除失败：${(err as Error).message}`)
    }
  }

  const resetCatalog = async () => {
    setResetting(true)
    try {
      const res = await apiFetch<{ ok: boolean; models: ClusterModelInfo[] }>('/api/models/reset', {
        method: 'POST',
      })
      setModels(res.models || [])
      setResetConfirmOpen(false)
      toast.success(`已恢复默认活跃 Claude 模型目录（${res.models?.length ?? 0} 个）`)
    } catch (err) {
      toast.error(`重置失败：${(err as Error).message}`)
    } finally {
      setResetting(false)
    }
  }

  const normalized = query.trim().toLowerCase()
  const filtered = normalized
    ? models.filter(
        (m) =>
          m.id.toLowerCase().includes(normalized) ||
          m.display_name.toLowerCase().includes(normalized) ||
          (m.description || '').toLowerCase().includes(normalized) ||
          (m.aliases || []).some((a) => a.toLowerCase().includes(normalized)),
      )
    : models

  return (
    <div className='space-y-6'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>模型广场</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            精简活跃 Claude 模型目录（共 {models.length} 个），含 5m/1h 缓存与超长上下文阶梯价
          </p>
        </div>
        <div className='flex flex-wrap items-center gap-2'>
          <div className='relative w-52 sm:w-60'>
            <Search className='absolute top-2.5 left-3 h-4 w-4 text-muted-foreground' />
            <Input
              placeholder='搜索模型 ID 或别名...'
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className='h-9 rounded-xl border-transparent bg-card pl-9 text-xs shadow-sm ring-1 ring-border/60 focus-visible:ring-primary/30'
            />
          </div>
          <Button
            size='sm'
            variant='secondary'
            className='h-9 gap-1.5 rounded-xl bg-card px-3 text-xs font-medium shadow-sm ring-1 ring-border/60 hover:bg-muted'
            onClick={() => setResetConfirmOpen(true)}
          >
            <RotateCcw className='h-3.5 w-3.5' />
            恢复默认目录
          </Button>
          <Button
            size='sm'
            className='h-9 gap-1.5 rounded-xl bg-primary px-3.5 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
            onClick={() => setAddOpen(true)}
          >
            <Plus className='h-3.5 w-3.5' />
            添加模型
          </Button>
        </div>
      </div>

      {loading ? (
        <div className='surface-card flex h-48 items-center justify-center text-sm text-muted-foreground'>
          正在加载模型目录...
        </div>
      ) : filtered.length === 0 ? (
        <div className='surface-card flex flex-col items-center justify-center gap-3 py-16 text-center'>
          <div className='flex h-12 w-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground'>
            <Boxes className='h-5 w-5' />
          </div>
          <div className='text-sm font-medium'>暂无匹配模型</div>
          <p className='max-w-sm text-xs text-muted-foreground'>
            点击右上角「添加模型」或「恢复默认目录」管理对外展示的模型列表。
          </p>
        </div>
      ) : (
        <div className='grid gap-4 md:grid-cols-2 xl:grid-cols-3'>
          {filtered.map((m) => {
            const p = m.pricing
            const isClaude = m.id.toLowerCase().includes('claude')
            const firstTier = p?.tiers?.[0]
            return (
              <div
                key={m.id}
                className='surface-card surface-card-hover flex flex-col justify-between p-5'
              >
                <div className='space-y-3.5'>
                  <div className='flex items-start justify-between gap-2.5'>
                    <div className='flex min-w-0 items-start gap-3'>
                      {isClaude ? (
                        <div
                          className='flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#D97757]/14 text-[#D97757] ring-1 ring-[#D97757]/20 dark:bg-[#D97757]/18 dark:text-[#f09b7c]'
                          title='Claude'
                        >
                          <ClaudeIcon className='h-5 w-5' />
                        </div>
                      ) : (
                        <div className='flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground'>
                          <Boxes className='h-5 w-5' />
                        </div>
                      )}
                      <div className='min-w-0'>
                        <h3 className='truncate text-[15px] font-semibold tracking-tight'>
                          {m.display_name || m.id}
                        </h3>
                        <button
                          type='button'
                          onClick={() => void copyId(m.id)}
                          className='mt-1 inline-flex max-w-full items-center gap-1.5 rounded-lg bg-muted/70 px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground'
                          title='点击复制模型 ID'
                        >
                          <span className='truncate'>{m.id}</span>
                          {copiedId === m.id ? (
                            <Check className='h-3 w-3 shrink-0 text-[#17c964]' />
                          ) : (
                            <Copy className='h-3 w-3 shrink-0 opacity-70' />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className='flex shrink-0 items-center gap-1'>
                      <span className='pill-soft-ok inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium tabular-nums'>
                        <Server className='h-2.5 w-2.5' />
                        {m.nodes?.length ?? 0}
                      </span>
                      <button
                        type='button'
                        onClick={() => void removeModel(m.id)}
                        className='rounded-lg p-1 text-muted-foreground/70 hover:bg-[#f31260]/10 hover:text-[#f31260]'
                        title='从列表移除'
                      >
                        <Trash2 className='h-3.5 w-3.5' />
                      </button>
                    </div>
                  </div>

                  {m.description ? (
                    <p className='line-clamp-2 text-xs leading-relaxed text-muted-foreground'>
                      {m.description}
                    </p>
                  ) : null}

                  <div className='flex flex-wrap gap-1.5'>
                    {m.aliases?.map((alias) => (
                      <span
                        key={alias}
                        className='pill-soft-primary rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium'
                      >
                        {alias}
                      </span>
                    ))}
                    {m.supports_adaptive_thinking ? (
                      <span className='inline-flex items-center gap-1 rounded-full bg-muted/80 px-2 py-0.5 text-[10.5px] font-medium text-foreground/80'>
                        <Sparkles className='h-2.5 w-2.5 text-primary' />
                        自适应思考
                      </span>
                    ) : null}
                    {m.supports_fast_mode ? (
                      <span className='pill-soft-warn inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium'>
                        <Zap className='h-2.5 w-2.5' />
                        Fast{p?.fast_multiplier ? ` ${p.fast_multiplier}×` : ''}
                      </span>
                    ) : null}
                    {firstTier ? (
                      <span className='rounded-full bg-[#f5a524]/12 px-2 py-0.5 text-[10px] font-medium text-[#c4841d] dark:text-[#f7b750]'>
                        &gt;{Math.round(firstTier.above_tokens / 1000)}k: {fmtMtok(firstTier.input_per_mtok)}/{fmtMtok(firstTier.output_per_mtok)}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className='mt-4 space-y-3 border-t border-border/50 pt-3.5'>
                  {p ? (
                    <div className='grid grid-cols-4 gap-1.5 text-center'>
                      <div className='rounded-lg bg-muted/45 px-1.5 py-1.5'>
                        <div className='text-[9.5px] text-muted-foreground'>输入/M</div>
                        <div className='mt-0.5 font-mono text-[11px] font-semibold tabular-nums'>
                          {fmtMtok(p.input_per_mtok)}
                        </div>
                      </div>
                      <div className='rounded-lg bg-muted/45 px-1.5 py-1.5'>
                        <div className='text-[9.5px] text-muted-foreground'>输出/M</div>
                        <div className='mt-0.5 font-mono text-[11px] font-semibold tabular-nums'>
                          {fmtMtok(p.output_per_mtok)}
                        </div>
                      </div>
                      <div className='rounded-lg bg-muted/45 px-1.5 py-1.5'>
                        <div className='text-[9.5px] text-muted-foreground'>缓读/M</div>
                        <div className='mt-0.5 font-mono text-[11px] font-semibold text-[#12a150] tabular-nums dark:text-[#45d483]'>
                          {fmtMtok(p.cache_read_per_mtok)}
                        </div>
                      </div>
                      <div className='rounded-lg bg-muted/45 px-1.5 py-1.5'>
                        <div className='text-[9.5px] text-muted-foreground'>1h写/M</div>
                        <div className='mt-0.5 font-mono text-[11px] font-semibold text-[#c4841d] tabular-nums dark:text-[#f7b750]'>
                          {fmtMtok(p.cache_create_1h_per_mtok)}
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <div className='flex items-center justify-between gap-2'>
                    <span className='truncate text-[11px] text-muted-foreground'>
                      在线节点：{m.nodes?.length ? m.nodes.join(', ') : '暂无在线节点'}
                    </span>
                    <Button
                      size='sm'
                      className='h-8 shrink-0 gap-1.5 rounded-xl bg-primary px-3 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
                      onClick={() => onTestModel(m.id)}
                    >
                      <Play className='h-3 w-3' />
                      去测试
                    </Button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div className='surface-card p-5 text-xs text-muted-foreground'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <span>
            双协议模型查询接口：
            <code className='mx-1.5 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground'>
              GET /v1/models
            </code>
            <code className='rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground'>
              GET /v1/models/:id
            </code>
          </span>
          <span>单价可在「系统设置」一键同步 LiteLLM / sub2api 价格表或手动覆写</span>
        </div>
      </div>

      {/* Add Custom Model Dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className='rounded-2xl sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>添加自定义模型</DialogTitle>
            <DialogDescription>保存后立即出现在模型广场、/v1/models 与对话测试中</DialogDescription>
          </DialogHeader>
          <div className='grid gap-3.5 py-2'>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>模型 ID</Label>
              <Input
                placeholder='例如 claude-opus-5-7'
                value={newId}
                onChange={(e) => setNewId(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>显示名称</Label>
              <Input
                placeholder='例如 Claude Opus 5.7'
                value={newDisplay}
                onChange={(e) => setNewDisplay(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>描述</Label>
              <Input
                placeholder='模型定位与适用场景'
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>别名（英文逗号分隔，可选）</Label>
              <Input
                placeholder='例如 opus-latest, default'
                value={newAliases}
                onChange={(e) => setNewAliases(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs'
              />
            </div>
            <div className='flex items-center justify-between rounded-xl bg-muted/45 px-3.5 py-2.5'>
              <span className='text-xs font-medium'>支持自适应思考 / Effort</span>
              <Switch checked={newThinking} onCheckedChange={setNewThinking} />
            </div>
            <div className='flex items-center justify-between rounded-xl bg-muted/45 px-3.5 py-2.5'>
              <span className='text-xs font-medium'>支持 Fast 模式</span>
              <Switch checked={newFast} onCheckedChange={setNewFast} />
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setAddOpen(false)}>
              取消
            </Button>
            <Button className='rounded-xl bg-primary text-primary-foreground hover:bg-primary/90' onClick={() => void addModel()}>
              确认添加
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm Reset Dialog */}
      <Dialog open={resetConfirmOpen} onOpenChange={setResetConfirmOpen}>
        <DialogContent className='rounded-2xl sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>恢复默认活跃模型目录？</DialogTitle>
            <DialogDescription>
              将重置为精简的 6 个当前活跃 Claude 模型（Opus 5.6/5.5、Fable 5.2、Sonnet 5.6/5.5、Haiku 5.5），你手动新增或删除的模型条目会被覆盖。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setResetConfirmOpen(false)}>
              取消
            </Button>
            <Button
              disabled={resetting}
              className='rounded-xl bg-primary text-primary-foreground hover:bg-primary/90'
              onClick={() => void resetCatalog()}
            >
              {resetting ? '恢复中...' : '确认恢复'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
