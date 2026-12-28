import { useCallback, useEffect, useState } from 'react'
import { Play, Plus, Save, Trash2 } from 'lucide-react'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { apiFetch, type LiveResponse, type PoolDefinition, type PoolPolicy } from '@/lib/api'

const STRATEGY_DESC: Record<PoolPolicy['intra_tier_strategy'], string> = {
  balanced: '按负载归一化与加权轮询均匀分摊并发压力',
  cache_first: '优先复用机器粘性与空闲节点，最大化 Prompt Cache',
  fill: '优先填满高权重节点后再溢出到下一台',
  ordered: '严格按节点顺序依次分配',
}

const DEFAULT_POLICY: PoolPolicy = {
  intra_tier_strategy: 'balanced',
  session_sticky_enabled: true,
  session_ttl_seconds: 3600,
  machine_sticky_enabled: true,
  machine_ttl_seconds: 86400,
  queue_wait_ms: 15000,
  session_queue_timeout_ms: 60000,
  sticky_escape_enabled: true,
  sticky_escape_ttft_ms: 15000,
  unbound_idle_first_window_seconds: 300,
}

export function PoolsPage({
  live,
  onRefresh,
}: {
  live: LiveResponse | null
  onRefresh: () => void
}) {
  const [pools, setPools] = useState<PoolDefinition[]>([])
  const [defaultPoolId, setDefaultPoolId] = useState('default')
  const [selectedId, setSelectedId] = useState('default')
  const [draft, setDraft] = useState<PoolDefinition | null>(null)
  const [saving, setSaving] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [newId, setNewId] = useState('')
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')

  const [exSession, setExSession] = useState('demo-session-1')
  const [exModel, setExModel] = useState('claude-sonnet-5-6')
  const [exResult, setExResult] = useState<unknown>(null)

  const loadPools = useCallback(async (keepId?: string) => {
    try {
      const res = await apiFetch<{
        ok: boolean
        default_pool_id: string
        pools: PoolDefinition[]
      }>('/api/pools')
      const list = res.pools || []
      setPools(list)
      setDefaultPoolId(res.default_pool_id || 'default')
      const targetId = keepId || selectedId
      const found = list.find((p) => p.id === targetId) || list[0] || null
      if (found) {
        setSelectedId(found.id)
        setDraft(structuredClone(found))
      }
    } catch (err) {
      toast.error(`加载号池失败：${(err as Error).message}`)
    }
  }, [selectedId])

  useEffect(() => {
    void loadPools()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const selectPool = (pool: PoolDefinition) => {
    setSelectedId(pool.id)
    setDraft(structuredClone(pool))
    setExResult(null)
  }

  const savePool = async () => {
    if (!draft) return
    setSaving(true)
    try {
      const res = await apiFetch<{ ok: boolean; pool: PoolDefinition }>('/api/pools', {
        method: 'POST',
        body: JSON.stringify(draft),
      })
      toast.success(`已保存号池 ${res.pool.name}`)
      await loadPools(res.pool.id)
      onRefresh()
    } catch (err) {
      toast.error(`保存失败：${(err as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  const createPool = async () => {
    const id = newId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-')
    if (!id) {
      toast.error('请输入合法的号池 ID（字母、数字、-、_）')
      return
    }
    try {
      const body: PoolDefinition = {
        id,
        name: newName.trim() || id,
        description: newDesc.trim(),
        enabled: true,
        policy: draft ? structuredClone(draft.policy) : { ...DEFAULT_POLICY },
      }
      const res = await apiFetch<{ ok: boolean; pool: PoolDefinition }>('/api/pools', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      setCreateOpen(false)
      setNewId('')
      setNewName('')
      setNewDesc('')
      toast.success(`已新建号池：${res.pool.name}`)
      await loadPools(res.pool.id)
      onRefresh()
    } catch (err) {
      toast.error(`创建失败：${(err as Error).message}`)
    }
  }

  const deletePool = async (id: string) => {
    if (id === defaultPoolId) return
    try {
      await apiFetch(`/api/pools/${encodeURIComponent(id)}`, { method: 'DELETE' })
      toast.success(`已删除号池 ${id}`)
      await loadPools(defaultPoolId)
      onRefresh()
    } catch (err) {
      toast.error(`删除失败：${(err as Error).message}`)
    }
  }

  const runExplain = async () => {
    try {
      const res = await apiFetch('/api/explain', {
        method: 'POST',
        body: JSON.stringify({
          pool_id: selectedId,
          session_id: exSession.trim(),
          model: exModel.trim(),
        }),
      })
      setExResult(res)
      toast.success('模拟完成（未占用实际并发）')
    } catch (err) {
      setExResult({ error: (err as Error).message })
      toast.error(`模拟失败：${(err as Error).message}`)
    }
  }

  const nodeCountFor = (poolId: string) =>
    (live?.connected_nodes || []).filter((n) => (n.pool_id || defaultPoolId) === poolId).length

  const selectedNode = (exResult as { selected_node?: { node_id?: string } } | null)?.selected_node?.node_id

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>号池与调度策略</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            支持多号池隔离（如 VIP / 常规 / 降级池），配合 API Key 绑定与 JEV 动态路由使用
          </p>
        </div>
        <Button
          size='sm'
          className='h-9 gap-1.5 rounded-xl bg-primary px-4 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
          onClick={() => setCreateOpen(true)}
        >
          <Plus className='h-3.5 w-3.5' />
          新建号池
        </Button>
      </div>

      {/* Pool Cards */}
      <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        {pools.map((p) => {
          const active = p.id === selectedId
          const count = nodeCountFor(p.id)
          return (
            <button
              key={p.id}
              type='button'
              onClick={() => selectPool(p)}
              className={`surface-card flex flex-col items-start gap-2 p-4 text-left transition-all ${
                active ? 'ring-2 ring-primary/60' : 'hover:bg-muted/30'
              }`}
            >
              <div className='flex w-full items-center justify-between gap-2'>
                <span className='truncate text-sm font-semibold'>{p.name}</span>
                <span className={p.enabled ? 'pill-soft-ok rounded-full px-2 py-0.5 text-[10px] font-medium' : 'pill-soft-warn rounded-full px-2 py-0.5 text-[10px] font-medium'}>
                  {p.enabled ? '启用' : '停用'}
                </span>
              </div>
              <div className='font-mono text-[11px] text-muted-foreground'>{p.id}</div>
              <div className='flex w-full items-center justify-between text-[11px] text-muted-foreground'>
                <span>{count} 台在线节点</span>
                <span>{p.policy.intra_tier_strategy}</span>
              </div>
            </button>
          )
        })}
      </div>

      <div className='grid gap-5 lg:grid-cols-2'>
        <div className='surface-card space-y-5 p-6'>
          <div className='flex items-start justify-between gap-3'>
            <div>
              <h3 className='text-[15px] font-semibold tracking-tight'>
                编辑号池：{draft?.name || selectedId}
              </h3>
              <p className='mt-0.5 font-mono text-[11px] text-muted-foreground'>{selectedId}</p>
            </div>
            {selectedId !== defaultPoolId ? (
              <Button
                variant='ghost'
                size='sm'
                className='h-8 gap-1 rounded-xl text-xs text-[#f31260] hover:bg-[#f31260]/10 hover:text-[#f31260]'
                onClick={() => void deletePool(selectedId)}
              >
                <Trash2 className='h-3.5 w-3.5' />
                删除
              </Button>
            ) : (
              <span className='pill-soft-primary rounded-full px-2.5 py-0.5 text-[10.5px] font-medium'>
                默认号池
              </span>
            )}
          </div>

          {!draft ? (
            <div className='py-12 text-center text-sm text-muted-foreground'>正在加载策略...</div>
          ) : (
            <div className='space-y-4'>
              <div className='grid gap-3 sm:grid-cols-2'>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>名称</Label>
                  <Input
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                  />
                </div>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>说明</Label>
                  <Input
                    value={draft.description}
                    placeholder='例如：高优客户独享池'
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                    className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                  />
                </div>
              </div>

              <div className='flex items-center justify-between gap-4 rounded-2xl bg-muted/45 px-4 py-3'>
                <div>
                  <div className='text-[13.5px] font-medium'>启用此号池</div>
                  <div className='text-xs text-muted-foreground'>停用后不接受新请求调度</div>
                </div>
                <Switch
                  checked={draft.enabled}
                  disabled={draft.id === defaultPoolId}
                  onCheckedChange={(v) => setDraft({ ...draft, enabled: v })}
                />
              </div>

              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>同档调度算法</Label>
                <Select
                  value={draft.policy.intra_tier_strategy}
                  onValueChange={(v) =>
                    setDraft({
                      ...draft,
                      policy: {
                        ...draft.policy,
                        intra_tier_strategy: v as PoolPolicy['intra_tier_strategy'],
                      },
                    })
                  }
                >
                  <SelectTrigger className='h-10 rounded-xl border-transparent bg-muted/60 shadow-none'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className='rounded-xl'>
                    <SelectItem value='balanced'>balanced · 均衡加权</SelectItem>
                    <SelectItem value='cache_first'>cache_first · 缓存优先</SelectItem>
                    <SelectItem value='fill'>fill · 顺序填满</SelectItem>
                    <SelectItem value='ordered'>ordered · 严格顺序</SelectItem>
                  </SelectContent>
                </Select>
                <p className='text-xs text-muted-foreground'>{STRATEGY_DESC[draft.policy.intra_tier_strategy]}</p>
              </div>

              <div className='space-y-2.5'>
                {[
                  {
                    key: 'session_sticky_enabled' as const,
                    title: '会话粘性',
                    desc: '同一 session_id 固定路由到原节点，保留常驻进程与缓存',
                  },
                  {
                    key: 'machine_sticky_enabled' as const,
                    title: '机器粘性',
                    desc: '同一来源设备尽量分配到同一台物理节点',
                  },
                  {
                    key: 'sticky_escape_enabled' as const,
                    title: '劣化自动逃逸',
                    desc: '原节点延迟偏高或错误率上升时自动切换',
                  },
                ].map((item) => (
                  <div key={item.key} className='flex items-center justify-between gap-4 rounded-2xl bg-muted/45 px-4 py-3'>
                    <div>
                      <div className='text-[13.5px] font-medium'>{item.title}</div>
                      <div className='text-xs text-muted-foreground'>{item.desc}</div>
                    </div>
                    <Switch
                      checked={draft.policy[item.key]}
                      onCheckedChange={(v) =>
                        setDraft({ ...draft, policy: { ...draft.policy, [item.key]: v } })
                      }
                    />
                  </div>
                ))}
              </div>

              <div className='grid grid-cols-2 gap-3'>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>粘性 TTL（秒）</Label>
                  <Input
                    type='number'
                    value={draft.policy.session_ttl_seconds}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        policy: { ...draft.policy, session_ttl_seconds: Number(e.target.value) || 3600 },
                      })
                    }
                    className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                  />
                </div>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>排队超时（ms）</Label>
                  <Input
                    type='number'
                    value={draft.policy.queue_wait_ms}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        policy: { ...draft.policy, queue_wait_ms: Number(e.target.value) || 15000 },
                      })
                    }
                    className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                  />
                </div>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>同会话串行等待（ms）</Label>
                  <Input
                    type='number'
                    value={draft.policy.session_queue_timeout_ms}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        policy: { ...draft.policy, session_queue_timeout_ms: Number(e.target.value) || 60000 },
                      })
                    }
                    className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                  />
                </div>
                <div className='grid gap-1.5'>
                  <Label className='text-xs text-muted-foreground'>逃逸 TTFT 阈值（ms）</Label>
                  <Input
                    type='number'
                    value={draft.policy.sticky_escape_ttft_ms}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        policy: { ...draft.policy, sticky_escape_ttft_ms: Number(e.target.value) || 15000 },
                      })
                    }
                    className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                  />
                </div>
              </div>

              <Button
                className='h-10 w-full gap-1.5 rounded-xl bg-primary text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
                disabled={saving}
                onClick={savePool}
              >
                <Save className='h-4 w-4' />
                {saving ? '正在同步...' : '保存号池策略并持久化'}
              </Button>
            </div>
          )}
        </div>

        <div className='surface-card space-y-5 p-6'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>路由模拟 · {selectedId}</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>只读演练选节点结果与排除原因</p>
          </div>
          <div className='grid gap-3 sm:grid-cols-2'>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>session_id</Label>
              <Input
                value={exSession}
                onChange={(e) => setExSession(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>model</Label>
              <Input
                value={exModel}
                onChange={(e) => setExModel(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
          </div>
          <Button variant='secondary' className='h-10 gap-1.5 rounded-xl px-5' onClick={runExplain}>
            <Play className='h-4 w-4' />
            运行模拟
          </Button>
          {exResult ? (
            <div className='space-y-3'>
              <div className='flex items-center gap-2 text-xs'>
                <span className='text-muted-foreground'>命中节点</span>
                <span className={selectedNode ? 'pill-soft-ok rounded-full px-2.5 py-0.5 font-medium' : 'pill-soft-warn rounded-full px-2.5 py-0.5 font-medium'}>
                  {selectedNode || '无可用节点'}
                </span>
              </div>
              <pre className='max-h-[420px] overflow-auto rounded-2xl bg-muted/50 p-4 font-mono text-[11px] leading-relaxed'>
                {JSON.stringify(exResult, null, 2)}
              </pre>
            </div>
          ) : (
            <div className='rounded-2xl bg-muted/40 py-16 text-center text-sm text-muted-foreground'>
              点击运行模拟查看号池 <code className='font-mono'>{selectedId}</code> 的实时调度决策
            </div>
          )}
        </div>
      </div>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className='rounded-2xl sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>新建号池</DialogTitle>
            <DialogDescription>创建后可在「物理节点」和「API Key」中分配到此号池</DialogDescription>
          </DialogHeader>
          <div className='grid gap-4 py-2'>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>号池 ID（英文/数字）</Label>
              <Input
                placeholder='例如 vip 或 downgrade'
                value={newId}
                onChange={(e) => setNewId(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>显示名称</Label>
              <Input
                placeholder='例如 VIP 专属池'
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>描述（可选）</Label>
              <Input
                placeholder='例如 仅限高优客户使用'
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60'
              />
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button className='rounded-xl bg-primary text-primary-foreground hover:bg-primary/90' onClick={() => void createPool()}>
              创建号池
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
