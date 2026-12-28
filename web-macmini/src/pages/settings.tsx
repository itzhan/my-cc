import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CloudDownload,
  Database,
  FileJson,
  Plus,
  RotateCcw,
  Save,
  Trash2,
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
  formatTime,
  type GeneralSettings,
  type ModelPrice,
  type PricingSyncMeta,
} from '@/lib/api'

interface PricingDiffItem {
  model_id: string
  status: 'added' | 'updated'
  has_override: boolean
  before: ModelPrice | null
  after: ModelPrice
}

interface PricingDiffPreview {
  source_used: string
  added_count: number
  updated_count: number
  unchanged_count: number
  items: PricingDiffItem[]
}

interface SettingsResponse {
  ok: boolean
  general: GeneralSettings
  pricing: Record<string, ModelPrice>
  pricing_overrides: Record<string, ModelPrice>
  pricing_synced?: Record<string, ModelPrice>
  pricing_sync_meta?: PricingSyncMeta
  default_sync_url?: string
  db_backend: string
  default_pool_id: string
}

function fmtRate(v: number | undefined): string {
  if (v == null || Number.isNaN(v)) return '-'
  return `$${Number(v.toFixed(4))}`
}

function tiersSummary(p: ModelPrice | null | undefined): string {
  if (!p?.tiers?.length) return ''
  return p.tiers
    .map((t) => `>${Math.round(t.above_tokens / 1000)}k:$${t.input_per_mtok}/$${t.output_per_mtok}`)
    .join(', ')
}

function numDiff(a: number | undefined, b: number | undefined): boolean {
  return Math.abs((a ?? 0) - (b ?? 0)) > 1e-6
}

export function SettingsPage() {
  const [data, setData] = useState<SettingsResponse | null>(null)
  const [general, setGeneral] = useState<GeneralSettings>({
    site_name: 'Mac mini 集群控制台',
    default_model: 'claude-sonnet-5-6',
    log_retention_days: 30,
    aux_haiku_pool_id: '',
  })
  const [overrides, setOverrides] = useState<Record<string, ModelPrice>>({})
  const [syncUrl, setSyncUrl] = useState('')
  const [proxyUrl, setProxyUrl] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importing, setImporting] = useState(false)
  const [diffPreview, setDiffPreview] = useState<PricingDiffPreview | null>(null)
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({})
  const [clearOverrides, setClearOverrides] = useState(true)
  const [applying, setApplying] = useState(false)
  const [newModelId, setNewModelId] = useState('')
  const [saving, setSaving] = useState(false)
  const [purging, setPurging] = useState(false)
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<SettingsResponse>('/api/settings')
      setData(res)
      setGeneral(res.general)
      setOverrides(res.pricing_overrides || {})
      setSyncUrl(res.pricing_sync_meta?.sync_url || res.default_sync_url || '')
      setProxyUrl(res.pricing_sync_meta?.proxy_url || '')
    } catch (err) {
      toast.error(`加载系统设置失败：${(err as Error).message}`)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const openDiffPreview = (preview: PricingDiffPreview) => {
    setDiffPreview(preview)
    const init: Record<string, boolean> = {}
    for (const item of preview.items) {
      init[item.model_id] = true
    }
    setSelectedIds(init)
    setClearOverrides(true)
  }

  const save = async () => {
    setSaving(true)
    try {
      const res = await apiFetch<SettingsResponse>('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          general,
          pricing_overrides: overrides,
        }),
      })
      setData(res)
      setGeneral(res.general)
      setOverrides(res.pricing_overrides || {})
      toast.success('系统设置与模型单价已保存并持久化')
    } catch (err) {
      toast.error(`保存失败：${(err as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  const fetchPricingPreview = async () => {
    setSyncing(true)
    try {
      const res = await apiFetch<{ ok: boolean; preview: PricingDiffPreview }>('/api/pricing/preview', {
        method: 'POST',
        body: JSON.stringify({
          url: syncUrl.trim() || undefined,
          proxy_url: proxyUrl.trim() || undefined,
        }),
      })
      openDiffPreview(res.preview)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSyncing(false)
    }
  }

  const previewImportJson = async () => {
    if (!importText.trim()) return
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(importText)
    } catch {
      toast.error('JSON 格式无效，请粘贴完整的 model_prices_and_context_window.json 内容')
      return
    }
    setImporting(true)
    try {
      const res = await apiFetch<{ ok: boolean; preview: PricingDiffPreview }>(
        '/api/pricing/preview-import',
        {
          method: 'POST',
          body: JSON.stringify({ json: parsedJson, source: 'manual-json-import' }),
        },
      )
      setImportOpen(false)
      setImportText('')
      openDiffPreview(res.preview)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setImporting(false)
    }
  }

  const applySelectedDiff = async () => {
    if (!diffPreview) return
    const entries: Record<string, ModelPrice> = {}
    for (const item of diffPreview.items) {
      if (selectedIds[item.model_id]) {
        entries[item.model_id] = item.after
      }
    }
    const count = Object.keys(entries).length
    if (count === 0) {
      toast.error('请至少勾选一项要应用的单价')
      return
    }
    setApplying(true)
    try {
      const res = await apiFetch<{ ok: boolean; applied_count: number }>('/api/pricing/apply', {
        method: 'POST',
        body: JSON.stringify({
          entries,
          source_used: diffPreview.source_used,
          sync_url: syncUrl.trim() || undefined,
          proxy_url: proxyUrl.trim() || undefined,
          clear_matching_overrides: clearOverrides,
        }),
      })
      toast.success(`已应用 ${res.applied_count} 个模型的单价更新`)
      setDiffPreview(null)
      await load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setApplying(false)
    }
  }

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const text = await file.text()
    setImportText(text)
    toast.info(`已读取文件 ${file.name}（${(text.length / 1024).toFixed(1)} KB）`)
  }

  const confirmPurgeLogs = async () => {
    setPurging(true)
    try {
      const res = await apiFetch<{ ok: boolean; deleted: number; retention_days: number }>(
        '/api/settings/purge-logs',
        { method: 'POST' },
      )
      setPurgeConfirmOpen(false)
      toast.success(`已清理 ${res.deleted} 条超过 ${res.retention_days} 天的历史日志`)
    } catch (err) {
      toast.error(`清理失败：${(err as Error).message}`)
    } finally {
      setPurging(false)
    }
  }

  const addOverride = () => {
    const id = newModelId.trim().toLowerCase()
    if (!id) return
    const base = data?.pricing?.[id] || {
      input_per_mtok: 2,
      output_per_mtok: 10,
      cache_read_per_mtok: 0.1,
      cache_create_5m_per_mtok: 2.5,
      cache_create_1h_per_mtok: 4,
      tiers: [],
    }
    setOverrides((prev) => ({ ...prev, [id]: structuredClone(base) }))
    setNewModelId('')
  }

  const updatePrice = (
    id: string,
    field: 'input_per_mtok' | 'output_per_mtok' | 'cache_read_per_mtok' | 'cache_create_5m_per_mtok' | 'cache_create_1h_per_mtok',
    raw: string,
  ) => {
    const val = Math.max(0, Number(raw) || 0)
    setOverrides((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || data?.pricing?.[id]), [field]: val },
    }))
  }

  const removeOverride = (id: string) => {
    setOverrides((prev) => {
      const copy = { ...prev }
      delete copy[id]
      return copy
    })
  }

  const effectiveEntries = Object.entries(data?.pricing || {}).sort(([a], [b]) => a.localeCompare(b))
  const overrideKeys = Object.keys(overrides).sort()
  const syncedMap = data?.pricing_synced || {}
  const syncMeta = data?.pricing_sync_meta
  const selectedCount = diffPreview
    ? diffPreview.items.filter((i) => selectedIds[i.model_id]).length
    : 0
  const anySelectedOverride = diffPreview
    ? diffPreview.items.some((i) => selectedIds[i.model_id] && i.has_override)
    : false

  return (
    <div className='space-y-6'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>系统设置</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            全局默认参数、日志清理、以及参考 sub2api 实现的 LiteLLM 价格差异预览与同步
          </p>
        </div>
        <Button
          disabled={saving}
          className='h-9 gap-1.5 rounded-xl bg-primary px-4 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
          onClick={() => void save()}
        >
          <Save className='h-3.5 w-3.5' />
          {saving ? '保存中...' : '保存设置'}
        </Button>
      </div>

      {/* Pricing Sync with Diff Preview */}
      <div className='surface-card space-y-4 p-6'>
        <div className='flex flex-wrap items-start justify-between gap-3'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>模型计费同步（先预览差异再确认）</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              拉取 <code className='rounded bg-muted px-1 py-0.5 font-mono text-[10.5px]'>model_prices_and_context_window.json</code> 后仅展示<strong>新增</strong>与<strong>单价有变化</strong>的模型，无变化的模型自动隐藏
            </p>
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            <Button
              size='sm'
              variant='secondary'
              className='h-9 gap-1.5 rounded-xl text-xs font-medium'
              onClick={() => setImportOpen(true)}
            >
              <FileJson className='h-3.5 w-3.5' />
              导入 JSON 预览
            </Button>
            <Button
              size='sm'
              disabled={syncing}
              className='h-9 gap-1.5 rounded-xl bg-primary px-4 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
              onClick={() => void fetchPricingPreview()}
            >
              <CloudDownload className={`h-3.5 w-3.5 ${syncing ? 'animate-pulse' : ''}`} />
              {syncing ? '拉取对比中...' : '检查并预览价格差异'}
            </Button>
          </div>
        </div>

        <div className='grid gap-3 md:grid-cols-3'>
          <div className='grid gap-1.5 md:col-span-2'>
            <Label className='text-xs text-muted-foreground'>同步源 URL（失败时自动回退官方 LiteLLM / jsDelivr 镜像）</Label>
            <Input
              value={syncUrl}
              onChange={(e) => setSyncUrl(e.target.value)}
              placeholder='https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json'
              className='h-9 rounded-xl border-transparent bg-muted/60 font-mono text-[11px] focus-visible:bg-card'
            />
          </div>
          <div className='grid gap-1.5'>
            <Label className='text-xs text-muted-foreground'>HTTP 代理（可选）</Label>
            <Input
              value={proxyUrl}
              onChange={(e) => setProxyUrl(e.target.value)}
              placeholder='例如 http://127.0.0.1:7890'
              className='h-9 rounded-xl border-transparent bg-muted/60 font-mono text-[11px] focus-visible:bg-card'
            />
          </div>
        </div>

        <div className='flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl bg-muted/40 px-4 py-2.5 text-[11.5px] text-muted-foreground'>
          <span>
            优先级：<strong className='text-foreground'>手动覆写 &gt; 已同步 &gt; 内置基准（对齐 vm2api）</strong>
          </span>
          <span>
            上次同步：
            {syncMeta?.last_synced_at_ms
              ? `${formatTime(syncMeta.last_synced_at_ms)}（${syncMeta.synced_count} 个模型 · ${syncMeta.source_used}）`
              : '尚未同步（当前使用内置精确费率）'}
          </span>
        </div>
      </div>

      <div className='grid gap-5 lg:grid-cols-3'>
        <div className='surface-card space-y-5 p-6 lg:col-span-2'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>基础配置</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>影响请求缺省模型、站点名称与日志留存策略</p>
          </div>
          <div className='grid gap-4 sm:grid-cols-2'>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>站点名称</Label>
              <Input
                value={general.site_name}
                onChange={(e) => setGeneral({ ...general, site_name: e.target.value })}
                className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>缺省模型（客户端未传 model 时）</Label>
              <Input
                value={general.default_model}
                onChange={(e) => setGeneral({ ...general, default_model: e.target.value })}
                className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>日志保留天数（1–365）</Label>
              <Input
                type='number'
                min={1}
                max={365}
                value={general.log_retention_days}
                onChange={(e) =>
                  setGeneral({
                    ...general,
                    log_retention_days: Math.min(365, Math.max(1, Number(e.target.value) || 30)),
                  })
                }
                className='h-10 rounded-xl border-transparent bg-muted/60 tabular-nums focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='grid gap-1.5 sm:col-span-2'>
              <Label className='text-xs text-muted-foreground'>
                Haiku 辅助分流号池 ID（可选，留空则与主会话共用当前号池）
              </Label>
              <Input
                value={general.aux_haiku_pool_id || ''}
                onChange={(e) => setGeneral({ ...general, aux_haiku_pool_id: e.target.value })}
                placeholder='例如 aux-haiku（仅在已创建独立辅助号池时填写）'
                className='h-10 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='flex items-end'>
              <Button
                variant='secondary'
                className='h-10 w-full gap-1.5 rounded-xl text-xs font-medium'
                onClick={() => setPurgeConfirmOpen(true)}
              >
                <Trash2 className='h-3.5 w-3.5 text-[#f31260]' />
                立即清理超 {general.log_retention_days} 天日志
              </Button>
            </div>
          </div>
        </div>

        <div className='surface-card flex flex-col justify-between p-6'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>运行时状态</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>当前调度器持久化后端</p>
            <div className='mt-5 space-y-2.5 text-xs'>
              <div className='flex items-center justify-between rounded-xl bg-muted/45 px-3.5 py-2.5'>
                <span className='flex items-center gap-2 text-muted-foreground'>
                  <Database className='h-3.5 w-3.5' />
                  存储后端
                </span>
                <span className={data?.db_backend === 'postgres' ? 'pill-soft-ok rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium' : 'pill-soft-warn rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium'}>
                  {data?.db_backend === 'postgres' ? 'PostgreSQL' : 'JSON 文件'}
                </span>
              </div>
              <div className='flex items-center justify-between rounded-xl bg-muted/45 px-3.5 py-2.5'>
                <span className='text-muted-foreground'>默认号池</span>
                <span className='font-mono font-medium'>{data?.default_pool_id || 'default'}</span>
              </div>
              <div className='flex items-center justify-between rounded-xl bg-muted/45 px-3.5 py-2.5'>
                <span className='text-muted-foreground'>生效定价条目</span>
                <span className='font-semibold tabular-nums'>{effectiveEntries.length}</span>
              </div>
              <div className='flex items-center justify-between rounded-xl bg-muted/45 px-3.5 py-2.5'>
                <span className='text-muted-foreground'>已同步 / 手动覆写</span>
                <span className='font-semibold tabular-nums'>
                  {Object.keys(syncedMap).length} / {overrideKeys.length}
                </span>
              </div>
            </div>
          </div>
          <Button
            variant='ghost'
            size='sm'
            className='mt-4 h-8 justify-start gap-1.5 rounded-xl text-xs text-muted-foreground hover:text-foreground'
            onClick={() => void load()}
          >
            <RotateCcw className='h-3.5 w-3.5' />
            重新载入服务端配置
          </Button>
        </div>
      </div>

      {/* Custom overrides */}
      <div className='surface-card overflow-hidden'>
        <div className='flex flex-wrap items-center justify-between gap-3 border-b border-border/50 px-6 py-4'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>手动模型单价覆写（USD / 1M Tokens）</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>优先级最高，保存后对新请求即时生效</p>
          </div>
          <div className='flex items-center gap-2'>
            <Input
              placeholder='例如 claude-sonnet-5-5'
              value={newModelId}
              onChange={(e) => setNewModelId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') addOverride()
              }}
              className='h-9 w-48 rounded-xl border-transparent bg-muted/60 font-mono text-xs focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
            />
            <Button size='sm' variant='secondary' className='h-9 gap-1 rounded-xl text-xs' onClick={addOverride}>
              <Plus className='h-3.5 w-3.5' />
              添加覆写
            </Button>
          </div>
        </div>

        <div className='overflow-x-auto'>
          <Table>
            <TableHeader>
              <TableRow className='border-border/50 hover:bg-transparent'>
                <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>模型 ID</TableHead>
                <TableHead className='h-10 px-3 text-xs font-medium text-muted-foreground'>输入</TableHead>
                <TableHead className='h-10 px-3 text-xs font-medium text-muted-foreground'>输出</TableHead>
                <TableHead className='h-10 px-3 text-xs font-medium text-muted-foreground'>缓存读</TableHead>
                <TableHead className='h-10 px-3 text-xs font-medium text-muted-foreground'>缓存写 5m</TableHead>
                <TableHead className='h-10 px-3 text-xs font-medium text-muted-foreground'>缓存写 1h</TableHead>
                <TableHead className='h-10 w-16 px-5 text-right text-xs font-medium text-muted-foreground'>移除</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {overrideKeys.length === 0 ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={7} className='h-20 text-center text-xs text-muted-foreground'>
                    当前未设置手动覆写，全部模型使用已同步或内置精确价格表
                  </TableCell>
                </TableRow>
              ) : (
                overrideKeys.map((id) => {
                  const row = overrides[id]
                  return (
                    <TableRow key={id} className='border-border/40 hover:bg-muted/25'>
                      <TableCell className='px-5 py-2.5 font-mono text-xs font-medium'>{id}</TableCell>
                      {(
                        [
                          'input_per_mtok',
                          'output_per_mtok',
                          'cache_read_per_mtok',
                          'cache_create_5m_per_mtok',
                          'cache_create_1h_per_mtok',
                        ] as const
                      ).map((field) => (
                        <TableCell key={field} className='px-2 py-2.5'>
                          <Input
                            type='number'
                            step='0.01'
                            min={0}
                            value={row[field]}
                            onChange={(e) => updatePrice(id, field, e.target.value)}
                            className='h-8 w-20 rounded-lg border-transparent bg-muted/60 font-mono text-xs tabular-nums focus-visible:bg-card'
                          />
                        </TableCell>
                      ))}
                      <TableCell className='px-5 py-2.5 text-right'>
                        <Button
                          size='icon'
                          variant='ghost'
                          className='h-7 w-7 rounded-lg text-[#f31260] hover:bg-[#f31260]/10 hover:text-[#f31260]'
                          onClick={() => removeOverride(id)}
                        >
                          <Trash2 className='h-3.5 w-3.5' />
                        </Button>
                      </TableCell>
                    </TableRow>
                  )
                })
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Effective table including tiers */}
      <div className='surface-card overflow-hidden'>
        <div className='border-b border-border/50 px-6 py-4'>
          <h3 className='text-[15px] font-semibold tracking-tight'>当前生效单价表（含超长上下文阶梯价）</h3>
          <p className='mt-0.5 text-xs text-muted-foreground'>
            精确区分缓存读取、5m/1h 缓存写入、以及 prompt 超阈值后的整单阶梯费率
          </p>
        </div>
        <div className='overflow-x-auto'>
          <Table>
            <TableHeader>
              <TableRow className='border-border/50 hover:bg-transparent'>
                <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>模型 / 来源</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs font-medium text-muted-foreground'>输入</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs font-medium text-muted-foreground'>输出</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs font-medium text-muted-foreground'>缓存读</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs font-medium text-muted-foreground'>写 5m</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs font-medium text-muted-foreground'>写 1h</TableHead>
                <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>超上下文阶梯 / Fast</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {effectiveEntries.map(([id, p]) => (
                <TableRow key={id} className='border-border/40 hover:bg-muted/35'>
                  <TableCell className='px-5 py-2.5 font-mono text-xs'>
                    <div className='flex flex-wrap items-center gap-1.5'>
                      <span>{id}</span>
                      {overrides[id] ? (
                        <span className='pill-soft-primary rounded-full px-1.5 py-0.5 text-[9.5px] font-medium'>覆写</span>
                      ) : syncedMap[id] ? (
                        <span className='pill-soft-ok rounded-full px-1.5 py-0.5 text-[9.5px] font-medium'>同步</span>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell className='px-4 py-2.5 text-right font-mono text-xs tabular-nums'>${p.input_per_mtok}</TableCell>
                  <TableCell className='px-4 py-2.5 text-right font-mono text-xs tabular-nums'>${p.output_per_mtok}</TableCell>
                  <TableCell className='px-4 py-2.5 text-right font-mono text-xs text-[#12a150] tabular-nums dark:text-[#45d483]'>${p.cache_read_per_mtok}</TableCell>
                  <TableCell className='px-4 py-2.5 text-right font-mono text-xs tabular-nums'>${p.cache_create_5m_per_mtok}</TableCell>
                  <TableCell className='px-4 py-2.5 text-right font-mono text-xs tabular-nums'>${p.cache_create_1h_per_mtok}</TableCell>
                  <TableCell className='px-5 py-2.5 text-[11px] text-muted-foreground'>
                    <div className='flex flex-wrap gap-1'>
                      {(p.tiers || []).map((t) => (
                        <span key={t.above_tokens} className='rounded-md bg-[#f5a524]/12 px-1.5 py-0.5 font-mono text-[10px] text-[#c4841d] dark:text-[#f7b750]'>
                          &gt;{Math.round(t.above_tokens / 1000)}k: ${t.input_per_mtok}/${t.output_per_mtok} (读${t.cache_read_per_mtok}/1h${t.cache_create_1h_per_mtok})
                        </span>
                      ))}
                      {p.fast_multiplier ? (
                        <span className='rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px]'>
                          fast {p.fast_multiplier}×
                        </span>
                      ) : null}
                      {(!p.tiers || p.tiers.length === 0) && !p.fast_multiplier ? '-' : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Pricing Diff Preview Dialog (ONLY added & changed rows shown!) */}
      <Dialog open={Boolean(diffPreview)} onOpenChange={(v) => !v && setDiffPreview(null)}>
        <DialogContent className='flex max-h-[85vh] flex-col rounded-2xl sm:max-w-4xl'>
          <DialogHeader>
            <DialogTitle>价格同步差异预览</DialogTitle>
            <DialogDescription className='flex flex-wrap items-center gap-2 pt-1 text-xs'>
              <span>来源：<code className='font-mono'>{diffPreview?.source_used}</code></span>
              <span className='pill-soft-ok rounded-full px-2 py-0.5 font-medium'>
                新增 {diffPreview?.added_count ?? 0} 个
              </span>
              <span className='pill-soft-warn rounded-full px-2 py-0.5 font-medium'>
                覆盖更新 {diffPreview?.updated_count ?? 0} 个
              </span>
              <span className='rounded-full bg-muted px-2 py-0.5 text-muted-foreground'>
                已隐藏 {diffPreview?.unchanged_count ?? 0} 个无变化模型
              </span>
            </DialogDescription>
          </DialogHeader>

          {!diffPreview || diffPreview.items.length === 0 ? (
            <div className='flex flex-col items-center justify-center gap-2 rounded-2xl bg-muted/40 py-14 text-center'>
              <CheckCircle2 className='h-8 w-8 text-[#17c964]' />
              <div className='text-sm font-medium'>所有模型单价与同步源完全一致</div>
              <p className='text-xs text-muted-foreground'>无需新增或覆盖任何条目</p>
            </div>
          ) : (
            <>
              <div className='flex flex-wrap items-center justify-between gap-2 text-xs'>
                <div className='flex items-center gap-2'>
                  <button
                    type='button'
                    onClick={() => {
                      const all: Record<string, boolean> = {}
                      for (const item of diffPreview.items) all[item.model_id] = true
                      setSelectedIds(all)
                    }}
                    className='text-primary hover:underline'
                  >
                    全选
                  </button>
                  <span className='text-muted-foreground'>/</span>
                  <button
                    type='button'
                    onClick={() => setSelectedIds({})}
                    className='text-muted-foreground hover:text-foreground'
                  >
                    全不选
                  </button>
                </div>
                {anySelectedOverride ? (
                  <label className='flex items-center gap-1.5 text-xs text-[#c4841d] dark:text-[#f7b750]'>
                    <input
                      type='checkbox'
                      checked={clearOverrides}
                      onChange={(e) => setClearOverrides(e.target.checked)}
                      className='accent-primary'
                    />
                    同时清除选中项的手动覆写（使同步价立即生效）
                  </label>
                ) : null}
              </div>

              <div className='min-h-0 flex-1 overflow-auto rounded-2xl border border-border/60'>
                <Table>
                  <TableHeader>
                    <TableRow className='border-border/50 bg-muted/40 hover:bg-muted/40'>
                      <TableHead className='h-9 w-10 px-3' />
                      <TableHead className='h-9 px-3 text-xs font-medium text-muted-foreground'>模型 / 动作</TableHead>
                      <TableHead className='h-9 px-3 text-xs font-medium text-muted-foreground'>输入 / 输出</TableHead>
                      <TableHead className='h-9 px-3 text-xs font-medium text-muted-foreground'>缓存读</TableHead>
                      <TableHead className='h-9 px-3 text-xs font-medium text-muted-foreground'>缓存写 5m / 1h</TableHead>
                      <TableHead className='h-9 px-3 text-xs font-medium text-muted-foreground'>阶梯 / Fast</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {diffPreview.items.map((item) => {
                      const checked = Boolean(selectedIds[item.model_id])
                      const b = item.before
                      const a = item.after
                      const ioChanged = b && (numDiff(b.input_per_mtok, a.input_per_mtok) || numDiff(b.output_per_mtok, a.output_per_mtok))
                      const readChanged = b && numDiff(b.cache_read_per_mtok, a.cache_read_per_mtok)
                      const writeChanged = b && (numDiff(b.cache_create_5m_per_mtok, a.cache_create_5m_per_mtok) || numDiff(b.cache_create_1h_per_mtok, a.cache_create_1h_per_mtok))
                      const bTier = tiersSummary(b)
                      const aTier = tiersSummary(a)
                      return (
                        <TableRow
                          key={item.model_id}
                          className='border-border/40 hover:bg-muted/30'
                          onClick={() =>
                            setSelectedIds((prev) => ({ ...prev, [item.model_id]: !prev[item.model_id] }))
                          }
                        >
                          <TableCell className='px-3 py-2.5' onClick={(e) => e.stopPropagation()}>
                            <input
                              type='checkbox'
                              checked={checked}
                              onChange={() =>
                                setSelectedIds((prev) => ({ ...prev, [item.model_id]: !prev[item.model_id] }))
                              }
                              className='h-4 w-4 accent-primary'
                            />
                          </TableCell>
                          <TableCell className='px-3 py-2.5'>
                            <div className='font-mono text-xs font-medium'>{item.model_id}</div>
                            <div className='mt-0.5 flex flex-wrap gap-1'>
                              <span
                                className={
                                  item.status === 'added'
                                    ? 'pill-soft-ok rounded-full px-1.5 py-0.5 text-[10px] font-medium'
                                    : 'pill-soft-warn rounded-full px-1.5 py-0.5 text-[10px] font-medium'
                                }
                              >
                                {item.status === 'added' ? '新增' : '覆盖更新'}
                              </span>
                              {item.has_override ? (
                                <span className='pill-soft-primary rounded-full px-1.5 py-0.5 text-[10px] font-medium'>
                                  含覆写
                                </span>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className='px-3 py-2.5 font-mono text-[11px] tabular-nums'>
                            {ioChanged && b ? (
                              <span className='inline-flex items-center gap-1'>
                                <span className='text-muted-foreground line-through'>
                                  {fmtRate(b.input_per_mtok)}/{fmtRate(b.output_per_mtok)}
                                </span>
                                <ArrowRight className='h-3 w-3 text-[#c4841d]' />
                                <span className='font-semibold text-[#c4841d] dark:text-[#f7b750]'>
                                  {fmtRate(a.input_per_mtok)}/{fmtRate(a.output_per_mtok)}
                                </span>
                              </span>
                            ) : (
                              <span>{fmtRate(a.input_per_mtok)}/{fmtRate(a.output_per_mtok)}</span>
                            )}
                          </TableCell>
                          <TableCell className='px-3 py-2.5 font-mono text-[11px] tabular-nums'>
                            {readChanged && b ? (
                              <span className='inline-flex items-center gap-1'>
                                <span className='text-muted-foreground line-through'>
                                  {fmtRate(b.cache_read_per_mtok)}
                                </span>
                                <ArrowRight className='h-3 w-3 text-[#c4841d]' />
                                <span className='font-semibold text-[#c4841d] dark:text-[#f7b750]'>
                                  {fmtRate(a.cache_read_per_mtok)}
                                </span>
                              </span>
                            ) : (
                              <span className='text-[#12a150] dark:text-[#45d483]'>{fmtRate(a.cache_read_per_mtok)}</span>
                            )}
                          </TableCell>
                          <TableCell className='px-3 py-2.5 font-mono text-[11px] tabular-nums'>
                            {writeChanged && b ? (
                              <span className='inline-flex items-center gap-1'>
                                <span className='text-muted-foreground line-through'>
                                  {fmtRate(b.cache_create_5m_per_mtok)}/{fmtRate(b.cache_create_1h_per_mtok)}
                                </span>
                                <ArrowRight className='h-3 w-3 text-[#c4841d]' />
                                <span className='font-semibold text-[#c4841d] dark:text-[#f7b750]'>
                                  {fmtRate(a.cache_create_5m_per_mtok)}/{fmtRate(a.cache_create_1h_per_mtok)}
                                </span>
                              </span>
                            ) : (
                              <span>{fmtRate(a.cache_create_5m_per_mtok)}/{fmtRate(a.cache_create_1h_per_mtok)}</span>
                            )}
                          </TableCell>
                          <TableCell className='px-3 py-2.5 font-mono text-[10.5px] text-muted-foreground'>
                            {bTier !== aTier ? (
                              <span>
                                {bTier || '无'} → <strong className='text-[#c4841d] dark:text-[#f7b750]'>{aTier || '无'}</strong>
                              </span>
                            ) : (
                              <span>{aTier || '-'}</span>
                            )}
                            {a.fast_multiplier ? (
                              <span className='ml-1.5 rounded bg-muted px-1 py-0.5 text-[10px]'>
                                fast {a.fast_multiplier}×
                              </span>
                            ) : null}
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            </>
          )}

          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setDiffPreview(null)}>
              关闭
            </Button>
            {diffPreview && diffPreview.items.length > 0 ? (
              <Button
                disabled={applying || selectedCount === 0}
                className='rounded-xl bg-primary text-primary-foreground hover:bg-primary/90'
                onClick={() => void applySelectedDiff()}
              >
                {applying ? '应用中...' : `确认应用选中项 (${selectedCount})`}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Two-step Purge Logs Confirmation Dialog */}
      <Dialog open={purgeConfirmOpen} onOpenChange={setPurgeConfirmOpen}>
        <DialogContent className='rounded-2xl sm:max-w-md'>
          <DialogHeader>
            <DialogTitle className='flex items-center gap-2 text-[#d10a51] dark:text-[#f54180]'>
              <AlertTriangle className='h-5 w-5' />
              确认清理历史日志？
            </DialogTitle>
            <DialogDescription>
              此操作将永久删除 PostgreSQL 中超过 <strong>{general.log_retention_days} 天</strong> 的{' '}
              <code className='font-mono text-xs'>request_logs</code> 与{' '}
              <code className='font-mono text-xs'>risk_blocked_logs</code> 记录，删除后<strong>无法恢复</strong>。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setPurgeConfirmOpen(false)}>
              取消
            </Button>
            <Button
              variant='destructive'
              disabled={purging}
              className='rounded-xl'
              onClick={() => void confirmPurgeLogs()}
            >
              {purging ? '正在清理...' : '确认永久清理'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual JSON Import Preview Dialog */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className='rounded-2xl sm:max-w-xl'>
          <DialogHeader>
            <DialogTitle>导入 LiteLLM / sub2api 价格 JSON 并预览差异</DialogTitle>
            <DialogDescription>
              解析后先进入差异预览弹窗，不会直接覆盖当前单价
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-3 py-2'>
            <Input type='file' accept='.json,application/json' onChange={handleFileUpload} className='h-9 rounded-xl text-xs' />
            <Textarea
              rows={8}
              placeholder='粘贴 model_prices_and_context_window.json 内容...'
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              className='rounded-2xl border-transparent bg-muted/60 font-mono text-[11px]'
            />
          </div>
          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setImportOpen(false)}>
              取消
            </Button>
            <Button
              disabled={importing || !importText.trim()}
              className='rounded-xl bg-primary text-primary-foreground hover:bg-primary/90'
              onClick={() => void previewImportJson()}
            >
              {importing ? '解析对比中...' : '解析并预览差异'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
