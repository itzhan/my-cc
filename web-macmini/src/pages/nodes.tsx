import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table'
import {
  ArrowUpDown,
  Gauge,
  MoreHorizontal,
  Pause,
  Play,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Terminal,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  apiFetch,
  formatRelative,
  formatTime,
  type ConnectedNodeMeta,
  type LiveResponse,
  type PoolDefinition,
} from '@/lib/api'

interface NodeRow {
  node_key: string
  node_id: string
  pool_id: string
  online: boolean
  enabled: boolean
  schedulable: boolean
  manual_paused: boolean
  reason: string | null
  weight_tier: number
  sub_weight: number
  in_flight: number
  max_concurrency: number
  quota_5h: number | null
  quota_7d: number | null
  reset_5h_ms: number | null
  reset_7d_ms: number | null
  supported_models: string[]
  auth_mode: string
  live_sessions: string[]
  last_seen_ms: number
}

export function NodesPage({
  live,
  onRefresh,
}: {
  live: LiveResponse | null
  onRefresh: () => void
}) {
  const [sorting, setSorting] = useState<SortingState>([])
  const [globalFilter, setGlobalFilter] = useState('')
  const [pools, setPools] = useState<PoolDefinition[]>([])
  const [editing, setEditing] = useState<NodeRow | null>(null)
  const [editPool, setEditPool] = useState('default')
  const [editTier, setEditTier] = useState('5')
  const [editWeight, setEditWeight] = useState('10')
  const [editConc, setEditConc] = useState('2')
  const [sessionDrawer, setSessionDrawer] = useState<NodeRow | null>(null)
  const [queryingUsage, setQueryingUsage] = useState<string | null>(null)
  const [usageSnapshots, setUsageSnapshots] = useState<
    Record<
      string,
      {
        subscription_type: string | null
        rate_limits_available: boolean
        five_hour?: { utilization_pct: number | null; resets_at_ms: number | null } | null
        seven_day?: { utilization_pct: number | null; resets_at_ms: number | null } | null
        fetched_at_ms: number
      }
    >
  >({})

  const loadPools = useCallback(async () => {
    try {
      const res = await apiFetch<{ ok: boolean; pools: PoolDefinition[] }>('/api/pools')
      setPools(res.pools || [])
    } catch {
      // Keep default fallback option if pools fail to load.
    }
  }, [])

  useEffect(() => {
    void loadPools()
  }, [loadPools])

  const rows = useMemo<NodeRow[]>(() => {
    const connMap = new Map<string, ConnectedNodeMeta>(
      (live?.connected_nodes || []).map((n) => [n.node_key, n]),
    )
    return (live?.scheduler?.nodes || []).map((n) => {
      const c = connMap.get(n.node_key)
      return {
        node_key: n.node_key,
        node_id: n.node_id,
        pool_id: c?.pool_id || live?.default_pool_id || 'default',
        online: Boolean(c),
        enabled: n.enabled,
        schedulable: n.schedulable,
        manual_paused: Boolean(c?.manual_paused),
        reason: n.unschedulable_reason,
        weight_tier: c?.weight_tier ?? n.weight_tier ?? 5,
        sub_weight: c?.sub_weight ?? n.sub_weight ?? 10,
        in_flight: n.in_flight ?? 0,
        max_concurrency: c?.max_concurrency ?? n.max_concurrency ?? 2,
        quota_5h: n.quota_util_5h_pct,
        quota_7d: n.quota_util_7d_pct,
        reset_5h_ms: n.quota_reset_5h_at_ms ?? null,
        reset_7d_ms: n.quota_reset_7d_at_ms ?? null,
        supported_models: c?.supported_models || [],
        auth_mode: c?.auth_mode || 'keychain_local',
        live_sessions: c?.live_sessions || [],
        last_seen_ms: c?.last_seen_ms || 0,
      }
    })
  }, [live])

  const openEdit = (row: NodeRow) => {
    setEditing(row)
    setEditPool(row.pool_id || 'default')
    setEditTier(String(row.weight_tier))
    setEditWeight(String(row.sub_weight))
    setEditConc(String(row.max_concurrency))
  }

  const saveEdit = async () => {
    if (!editing) return
    try {
      await apiFetch(`/api/nodes/${encodeURIComponent(editing.node_key)}/config`, {
        method: 'POST',
        body: JSON.stringify({
          pool_id: editPool,
          weight_tier: Number(editTier),
          sub_weight: Number(editWeight),
          max_concurrency: Number(editConc),
        }),
      })
      toast.success(`已更新 ${editing.node_id}`)
      setEditing(null)
      onRefresh()
    } catch (err) {
      toast.error(`更新失败：${(err as Error).message}`)
    }
  }

  const doRecover = async (row: NodeRow) => {
    try {
      await apiFetch(`/api/nodes/${encodeURIComponent(row.node_key)}/recover`, { method: 'POST' })
      toast.success(`已恢复 ${row.node_id}`)
      onRefresh()
    } catch (err) {
      toast.error(`恢复失败：${(err as Error).message}`)
    }
  }

  const doToggle = async (row: NodeRow, schedulable: boolean) => {
    try {
      await apiFetch(`/api/nodes/${encodeURIComponent(row.node_key)}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ schedulable }),
      })
      toast.success(schedulable ? `已恢复 ${row.node_id} 接单` : `已暂停 ${row.node_id} 接单（已持久化）`)
      onRefresh()
    } catch (err) {
      toast.error(`操作失败：${(err as Error).message}`)
    }
  }

  const doCloseSession = async (nodeKey: string, sessionId: string) => {
    try {
      await apiFetch(
        `/api/nodes/${encodeURIComponent(nodeKey)}/sessions/${encodeURIComponent(sessionId)}/close`,
        { method: 'POST' },
      )
      toast.success(`已关闭会话：${sessionId}`)
      onRefresh()
    } catch (err) {
      toast.error(`关闭失败：${(err as Error).message}`)
    }
  }

  const doQueryUsage = async (row: NodeRow) => {
    if (!row.online) {
      toast.error('节点离线，无法查询额度')
      return
    }
    setQueryingUsage(row.node_key)
    try {
      const res = await apiFetch<{
        ok: boolean
        usage: {
          subscription_type: string | null
          rate_limits_available: boolean
          five_hour?: { utilization_pct: number | null; resets_at_ms: number | null } | null
          seven_day?: { utilization_pct: number | null; resets_at_ms: number | null } | null
          fetched_at_ms: number
        }
      }>(`/api/nodes/${encodeURIComponent(row.node_key)}/usage`, { method: 'POST' })
      if (res.usage) {
        setUsageSnapshots((prev) => ({ ...prev, [row.node_key]: res.usage }))
        const u5 = res.usage.five_hour?.utilization_pct
        const u7 = res.usage.seven_day?.utilization_pct
        toast.success(
          `${row.node_id} 额度已刷新：5h ${u5 != null ? `${u5}%` : '-'} / 7d ${u7 != null ? `${u7}%` : '-'}`,
        )
        onRefresh()
      }
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setQueryingUsage(null)
    }
  }

  const columns = useMemo<ColumnDef<NodeRow>[]>(
    () => [
      {
        accessorKey: 'node_id',
        header: ({ column }) => (
          <button
            type='button'
            className='inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground'
            onClick={() => column.toggleSorting(column.getIsSorted() === 'asc')}
          >
            节点 / 号池
            <ArrowUpDown className='h-3 w-3' />
          </button>
        ),
        cell: ({ row }) => (
          <div className='space-y-1'>
            <div className='flex items-center gap-2'>
              <span className='text-[13.5px] font-semibold'>{row.original.node_id}</span>
              <span className='pill-soft-primary rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium'>
                {row.original.pool_id}
              </span>
            </div>
            <div className='font-mono text-[11px] text-muted-foreground'>{row.original.node_key}</div>
          </div>
        ),
      },
      {
        id: 'status',
        header: '状态',
        cell: ({ row }) => {
          const r = row.original
          if (!r.online) {
            return <span className='pill-soft-bad rounded-full px-2.5 py-0.5 text-[11.5px] font-medium'>离线</span>
          }
          if (r.manual_paused) {
            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className='pill-soft-warn cursor-default rounded-full px-2.5 py-0.5 text-[11.5px] font-medium'>
                    手动暂停
                  </span>
                </TooltipTrigger>
                <TooltipContent>已持久化到数据库，重启后仍保持暂停</TooltipContent>
              </Tooltip>
            )
          }
          if (!r.schedulable) {
            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className='pill-soft-warn cursor-default rounded-full px-2.5 py-0.5 text-[11.5px] font-medium'>
                    {r.reason || '已暂停'}
                  </span>
                </TooltipTrigger>
                <TooltipContent>原因：{r.reason || '临时不可调度'}</TooltipContent>
              </Tooltip>
            )
          }
          return <span className='pill-soft-ok rounded-full px-2.5 py-0.5 text-[11.5px] font-medium'>可调度</span>
        },
      },
      {
        accessorKey: 'weight_tier',
        header: ({ column }) => (
          <button
            type='button'
            className='inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground'
            onClick={() => column.toggleSorting(column.getIsSorted() === 'asc')}
          >
            权重
            <ArrowUpDown className='h-3 w-3' />
          </button>
        ),
        cell: ({ row }) => (
          <span className='rounded-lg bg-muted/70 px-2 py-1 text-xs font-medium tabular-nums'>
            T{row.original.weight_tier} · W{row.original.sub_weight}
          </span>
        ),
      },
      {
        id: 'concurrency',
        header: '并发槽位',
        cell: ({ row }) => {
          const r = row.original
          const pct = Math.min(100, (r.in_flight / Math.max(1, r.max_concurrency)) * 100)
          return (
            <div className='w-28 space-y-1.5'>
              <div className='flex justify-between text-[11.5px] tabular-nums'>
                <span className='font-medium'>
                  {r.in_flight} / {r.max_concurrency}
                </span>
                <span className='text-muted-foreground'>{Math.round(pct)}%</span>
              </div>
              <Progress value={pct} className='h-1.5' />
            </div>
          )
        },
      },
      {
        id: 'quota',
        header: '被动 5h / 7d 窗口',
        cell: ({ row }) => {
          const { quota_5h: q5, quota_7d: q7, reset_5h_ms: r5, reset_7d_ms: r7 } = row.original
          return (
            <div className='w-36 space-y-1.5 text-[10.5px] tabular-nums'>
              <div className='space-y-0.5'>
                <div className='flex justify-between gap-1'>
                  <span className='text-muted-foreground'>5h</span>
                  <span className='font-medium'>
                    {q5 != null ? `${q5.toFixed(0)}%` : '-'}
                    {r5 ? <span className='ml-1 font-normal text-muted-foreground'>{formatRelative(r5)}</span> : null}
                  </span>
                </div>
                <Progress value={Math.min(100, q5 ?? 0)} className='h-1' />
              </div>
              <div className='space-y-0.5'>
                <div className='flex justify-between gap-1'>
                  <span className='text-muted-foreground'>7d</span>
                  <span className='font-medium'>
                    {q7 != null ? `${q7.toFixed(0)}%` : '-'}
                    {r7 ? <span className='ml-1 font-normal text-muted-foreground'>{formatRelative(r7)}</span> : null}
                  </span>
                </div>
                <Progress value={Math.min(100, q7 ?? 0)} className='h-1' />
              </div>
            </div>
          )
        },
      },
      {
        id: 'models',
        header: '上报模型',
        cell: ({ row }) => {
          const list = row.original.supported_models
          if (list.length === 0) return <span className='text-xs text-muted-foreground'>未上报</span>
          return (
            <div className='flex max-w-[180px] flex-wrap gap-1'>
              {list.slice(0, 2).map((m) => (
                <span key={m} className='rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground'>
                  {m.replace(/^claude-/, '')}
                </span>
              ))}
              {list.length > 2 ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className='rounded-md bg-muted/70 px-1.5 py-0.5 text-[10px] text-muted-foreground'>
                      +{list.length - 2}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className='font-mono text-[11px]'>{list.join('\n')}</TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          )
        },
      },
      {
        id: 'sessions',
        header: '会话',
        cell: ({ row }) => (
          <Button
            variant='ghost'
            size='sm'
            className='h-7 gap-1.5 rounded-lg bg-muted/60 px-2.5 text-xs font-medium tabular-nums hover:bg-muted'
            onClick={() => setSessionDrawer(row.original)}
          >
            <Terminal className='h-3 w-3 text-muted-foreground' />
            {row.original.live_sessions.length}
          </Button>
        ),
      },
      {
        id: 'last_seen',
        header: '心跳',
        cell: ({ row }) => (
          <span className='text-xs text-muted-foreground tabular-nums'>
            {formatTime(row.original.last_seen_ms)}
          </span>
        ),
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) => {
          const r = row.original
          return (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='ghost' size='icon' className='h-8 w-8 rounded-xl'>
                  <MoreHorizontal className='h-4 w-4' />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end' className='rounded-xl'>
                <DropdownMenuItem onClick={() => openEdit(r)}>
                  <SlidersHorizontal className='mr-2 h-4 w-4' />
                  调整号池 / 权重 / 并发
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setSessionDrawer(r)}>
                  <Terminal className='mr-2 h-4 w-4' />
                  查看常驻会话与模型
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!r.online || queryingUsage === r.node_key}
                  onClick={() => void doQueryUsage(r)}
                >
                  <Gauge className='mr-2 h-4 w-4' />
                  {queryingUsage === r.node_key ? '正在查额度...' : '手动查额度（10m 冷却）'}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {r.schedulable && !r.manual_paused ? (
                  <DropdownMenuItem onClick={() => doToggle(r, false)}>
                    <Pause className='mr-2 h-4 w-4' />
                    暂停接单
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onClick={() => doToggle(r, true)}>
                    <Play className='mr-2 h-4 w-4' />
                    恢复接单
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => doRecover(r)}>
                  <RotateCcw className='mr-2 h-4 w-4' />
                  清除冷却
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )
        },
      },
    ],
    [],
  )

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting, globalFilter },
    onSortingChange: setSorting,
    onGlobalFilterChange: setGlobalFilter,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  })

  const poolOptions = pools.length > 0 ? pools : [{ id: 'default', name: '默认号池' } as PoolDefinition]

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>Mac mini 物理节点</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            管理所属号池、权重档位、并发槽位、上报模型与被动限额窗口
          </p>
        </div>
        <div className='relative w-full sm:w-64'>
          <Search className='absolute top-2.5 left-3 h-4 w-4 text-muted-foreground' />
          <Input
            placeholder='搜索节点 / 号池...'
            value={globalFilter}
            onChange={(e) => setGlobalFilter(e.target.value)}
            className='h-9 rounded-xl border-transparent bg-card pl-9 text-xs shadow-sm ring-1 ring-border/60 focus-visible:ring-primary/30'
          />
        </div>
      </div>

      <div className='surface-card overflow-hidden'>
        <div className='overflow-x-auto'>
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((hg) => (
                <TableRow key={hg.id} className='border-border/50 hover:bg-transparent'>
                  {hg.headers.map((h) => (
                    <TableHead key={h.id} className='h-11 px-4 text-xs font-medium text-muted-foreground'>
                      {h.isPlaceholder ? null : flexRender(h.column.columnDef.header, h.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.length === 0 ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={columns.length} className='h-32 text-center text-sm text-muted-foreground'>
                    暂无匹配的 Mac mini 节点
                  </TableCell>
                </TableRow>
              ) : (
                table.getRowModel().rows.map((row) => (
                  <TableRow key={row.id} className='border-border/40 hover:bg-muted/35'>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id} className='px-4 py-3.5'>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      <Dialog open={Boolean(editing)} onOpenChange={(v) => !v && setEditing(null)}>
        <DialogContent className='rounded-2xl sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>调整节点：{editing?.node_id}</DialogTitle>
            <DialogDescription>保存后立即同步到调度引擎并持久化</DialogDescription>
          </DialogHeader>
          <div className='grid gap-4 py-2'>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>所属号池</Label>
              <Select value={editPool} onValueChange={setEditPool}>
                <SelectTrigger className='h-10 rounded-xl border-transparent bg-muted/60 shadow-none'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className='rounded-xl'>
                  {poolOptions.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name} ({p.id})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>权重档位（1–10，越高越优先）</Label>
              <Input
                type='number'
                min={1}
                max={10}
                value={editTier}
                onChange={(e) => setEditTier(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>同档子权重</Label>
              <Input
                type='number'
                min={1}
                value={editWeight}
                onChange={(e) => setEditWeight(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>最大并发槽位</Label>
              <Input
                type='number'
                min={1}
                value={editConc}
                onChange={(e) => setEditConc(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setEditing(null)}>
              取消
            </Button>
            <Button className='rounded-xl bg-primary text-primary-foreground hover:bg-primary/90' onClick={saveEdit}>
              保存并同步
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Sheet open={Boolean(sessionDrawer)} onOpenChange={(v) => !v && setSessionDrawer(null)}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>节点详情 · {sessionDrawer?.node_id}</SheetTitle>
            <SheetDescription>查看常驻会话与该节点实时上报的可用模型</SheetDescription>
          </SheetHeader>
          <div className='mt-5 space-y-5'>
            {sessionDrawer ? (
              <div className='space-y-2.5 rounded-2xl bg-muted/40 p-3.5'>
                <div className='flex items-center justify-between gap-2'>
                  <div>
                    <div className='text-xs font-medium'>按需手动查额度（/usage）</div>
                    <div className='text-[10.5px] text-muted-foreground'>
                      不做后台轮询，单节点 10 分钟冷却保护
                    </div>
                  </div>
                  <Button
                    size='sm'
                    variant='secondary'
                    disabled={!sessionDrawer.online || queryingUsage === sessionDrawer.node_key}
                    className='h-7 shrink-0 gap-1 rounded-lg text-[11px]'
                    onClick={() => void doQueryUsage(sessionDrawer)}
                  >
                    <Gauge className='h-3 w-3' />
                    {queryingUsage === sessionDrawer.node_key ? '查询中...' : '查额度'}
                  </Button>
                </div>
                {usageSnapshots[sessionDrawer.node_key] ? (
                  <div className='space-y-1 border-t border-border/40 pt-2 text-[11px] text-muted-foreground'>
                    <div>
                      订阅类型：
                      <span className='font-mono text-foreground'>
                        {usageSnapshots[sessionDrawer.node_key].subscription_type || 'API / 未知'}
                      </span>
                    </div>
                    <div className='tabular-nums'>
                      5h：{usageSnapshots[sessionDrawer.node_key].five_hour?.utilization_pct ?? '-'}% · 7d：
                      {usageSnapshots[sessionDrawer.node_key].seven_day?.utilization_pct ?? '-'}%
                    </div>
                    <div>
                      查询时间：{formatTime(usageSnapshots[sessionDrawer.node_key].fetched_at_ms)}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className='space-y-2'>
              <div className='text-xs font-medium text-muted-foreground'>上报支持模型</div>
              {!sessionDrawer || sessionDrawer.supported_models.length === 0 ? (
                <div className='rounded-xl bg-muted/40 p-3 text-xs text-muted-foreground'>尚未上报模型</div>
              ) : (
                <div className='flex flex-wrap gap-1.5'>
                  {sessionDrawer.supported_models.map((m) => (
                    <span key={m} className='pill-soft-primary rounded-full px-2.5 py-0.5 font-mono text-[11px]'>
                      {m}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className='space-y-2.5'>
              <div className='text-xs font-medium text-muted-foreground'>常驻内存会话</div>
              {!sessionDrawer || sessionDrawer.live_sessions.length === 0 ? (
                <div className='rounded-2xl bg-muted/40 py-8 text-center text-sm text-muted-foreground'>
                  暂无常驻会话
                </div>
              ) : (
                sessionDrawer.live_sessions.map((sid) => (
                  <div key={sid} className='flex items-center justify-between gap-2 rounded-xl bg-muted/50 px-3.5 py-2.5 text-xs'>
                    <span className='truncate font-mono'>{sid}</span>
                    <Button
                      size='sm'
                      variant='ghost'
                      className='h-7 shrink-0 rounded-lg text-[#f31260] hover:bg-[#f31260]/10 hover:text-[#f31260]'
                      onClick={() => doCloseSession(sessionDrawer.node_key, sid)}
                    >
                      <Trash2 className='mr-1 h-3.5 w-3.5' />
                      关闭
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
