import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
  type ColumnDef,
  type PaginationState,
} from '@tanstack/react-table'
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Download,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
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
import {
  apiFetch,
  formatTime,
  formatUsd,
  type ActiveSessionRow,
  type LiveResponse,
  type RequestLogEntry,
} from '@/lib/api'

interface LogsResponse {
  ok: boolean
  logs: RequestLogEntry[]
  total: number
  active_sessions: ActiveSessionRow[]
}

const KIND_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'ok', label: '成功' },
  { id: 'error', label: '错误' },
  { id: '429', label: '429' },
  { id: '5xx', label: '5xx' },
]

const PROTO_OPTIONS = [
  { id: 'all', label: '全部协议' },
  { id: 'anthropic', label: 'anthropic' },
  { id: 'openai', label: 'openai' },
  { id: 'playground', label: 'playground' },
]

const PAGE_SIZE_OPTIONS = [10, 30, 50, 100] as const

function csvEscape(v: unknown): string {
  const s = v == null ? '' : String(v)
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replaceAll('"', '""')}"`
  }
  return s
}

function downloadFile(name: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export function LogsPage({
  live,
  initialKind = 'all',
}: {
  live: LiveResponse | null
  initialKind?: string
}) {
  const [kind, setKind] = useState(initialKind || 'all')
  const [protocol, setProtocol] = useState('all')
  const [session, setSession] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [logs, setLogs] = useState<RequestLogEntry[]>(live?.recent_logs || [])
  const [activeSessions, setActiveSessions] = useState<ActiveSessionRow[]>([])
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [selected, setSelected] = useState<RequestLogEntry | null>(null)
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: 0, pageSize: 10 })

  useEffect(() => {
    const t = setTimeout(() => setSearchQuery(searchInput.trim()), 250)
    return () => clearTimeout(t)
  }, [searchInput])

  useEffect(() => {
    setPagination((prev) => (prev.pageIndex === 0 ? prev : { ...prev, pageIndex: 0 }))
  }, [kind, protocol, session, searchQuery])

  useEffect(() => {
    setPagination((prev) => {
      const maxPage = Math.max(0, Math.ceil(logs.length / prev.pageSize) - 1)
      return prev.pageIndex > maxPage ? { ...prev, pageIndex: maxPage } : prev
    })
  }, [logs.length])

  const buildQs = useCallback(
    (limit: number) => {
      const p = new URLSearchParams()
      p.set('kind', kind)
      p.set('protocol', protocol)
      if (session) p.set('session', session)
      if (searchQuery) p.set('q', searchQuery)
      p.set('limit', String(limit))
      return p.toString()
    },
    [kind, protocol, session, searchQuery],
  )

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const res = await apiFetch<LogsResponse>(`/api/logs?${buildQs(200)}`)
        setLogs(res.logs || [])
        setActiveSessions(res.active_sessions || [])
      } catch (err) {
        if (!silent) toast.error(`加载日志失败：${(err as Error).message}`)
      } finally {
        setLoading(false)
      }
    },
    [buildQs],
  )

  useEffect(() => {
    void load(true)
    const id = setInterval(() => void load(true), 6000)
    return () => clearInterval(id)
  }, [load])

  const handleExport = async (fmt: 'csv' | 'json') => {
    setExporting(true)
    try {
      const res = await apiFetch<LogsResponse>(`/api/logs?${buildQs(2000)}`)
      const rows = res.logs || []
      const stamp = new Date().toISOString().replaceAll(':', '-').slice(0, 19)
      if (fmt === 'json') {
        downloadFile(`macmini-logs-${stamp}.json`, JSON.stringify(rows, null, 2), 'application/json;charset=utf-8')
      } else {
        const headers = [
          'time',
          'request_id',
          'http_status',
          'ok',
          'protocol',
          'is_stream',
          'sticky_hit',
          'key_label',
          'session_id',
          'cli_session_uuid',
          'node_key',
          'model',
          'attempts',
          'ttft_ms',
          'duration_ms',
          'input_tokens',
          'output_tokens',
          'cache_read_tokens',
          'cache_create_tokens',
          'cache_create_1h_tokens',
          'cost_usd',
          'error_code',
          'error_message',
        ]
        const lines = [headers.join(',')]
        for (const r of rows) {
          lines.push(
            [
              new Date(r.ts_ms).toISOString(),
              r.request_id,
              r.http_status,
              r.ok,
              r.protocol || 'anthropic',
              r.is_stream ?? false,
              r.sticky_hit ?? false,
              r.key_label || r.key_id || '',
              r.session_id,
              r.cli_session_uuid || '',
              r.node_key,
              r.model,
              r.attempts,
              r.ttft_ms ?? '',
              r.duration_ms,
              r.input_tokens,
              r.output_tokens,
              r.cache_read_tokens,
              r.cache_create_tokens ?? 0,
              r.cache_create_1h_tokens ?? 0,
              r.cost_usd ?? 0,
              r.error_code || '',
              r.error_message || '',
            ]
              .map(csvEscape)
              .join(','),
          )
        }
        downloadFile(`macmini-logs-${stamp}.csv`, `\uFEFF${lines.join('\n')}`, 'text/csv;charset=utf-8')
      }
      toast.success(`已导出 ${rows.length} 条 ${fmt.toUpperCase()} 日志`)
    } catch (err) {
      toast.error(`导出失败：${(err as Error).message}`)
    } finally {
      setExporting(false)
    }
  }

  const columns = useMemo<ColumnDef<RequestLogEntry>[]>(
    () => [
      {
        id: 'ts',
        header: '时间',
        cell: ({ row }) => (
          <span className='text-xs text-muted-foreground tabular-nums'>{formatTime(row.original.ts_ms)}</span>
        ),
      },
      {
        id: 'status',
        header: '状态 / 协议',
        cell: ({ row }) => {
          const r = row.original
          const proto = r.protocol || 'anthropic'
          return (
            <div className='flex flex-wrap items-center gap-1.5'>
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                  r.ok ? 'pill-soft-ok' : 'pill-soft-bad'
                }`}
              >
                {r.http_status}
              </span>
              <span className='rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground'>
                {proto}
              </span>
              {r.is_stream ? (
                <span className='pill-soft-primary rounded-full px-1.5 py-0.5 text-[9.5px] font-medium'>
                  流式
                </span>
              ) : null}
              {r.sticky_hit ? (
                <span className='pill-soft-ok rounded-full px-1.5 py-0.5 text-[9.5px] font-medium'>
                  粘性
                </span>
              ) : null}
              {r.attempts > 1 ? (
                <span className='pill-soft-warn rounded-full px-2 py-0.5 text-[10px] font-medium'>
                  切机×{r.attempts}
                </span>
              ) : null}
            </div>
          )
        },
      },
      {
        id: 'key',
        header: '客户 Key',
        cell: ({ row }) => (
          <span className='text-xs text-muted-foreground'>
            {row.original.key_label || row.original.key_id || 'playground'}
          </span>
        ),
      },
      {
        accessorKey: 'session_id',
        header: 'Session',
        cell: ({ row }) => (
          <div className='space-y-0.5'>
            <div className='max-w-[140px] truncate font-mono text-xs'>{row.original.session_id}</div>
            {row.original.cli_session_uuid ? (
              <div className='font-mono text-[10px] text-primary' title={row.original.cli_session_uuid}>
                UUID {row.original.cli_session_uuid.slice(0, 8)}…
              </div>
            ) : null}
          </div>
        ),
      },
      {
        accessorKey: 'node_key',
        header: '节点 / 模型',
        cell: ({ row }) => (
          <div className='space-y-0.5'>
            <div className='text-xs font-medium'>{row.original.node_key || '—'}</div>
            <div className='font-mono text-[10.5px] text-muted-foreground'>{row.original.model}</div>
          </div>
        ),
      },
      {
        id: 'ttft',
        header: 'TTFT / 耗时',
        cell: ({ row }) => (
          <span className='text-xs font-medium tabular-nums'>
            {row.original.ttft_ms != null ? `${row.original.ttft_ms}ms` : '—'}
            <span className='font-normal text-muted-foreground'> / {row.original.duration_ms}ms</span>
          </span>
        ),
      },
      {
        id: 'tokens',
        header: 'Token（读 / 写缓存）',
        cell: ({ row }) => {
          const r = row.original
          const cc = r.cache_create_tokens ?? 0
          return (
            <div className='space-y-0.5 font-mono text-[11px] tabular-nums'>
              <div>
                {r.input_tokens}/{r.output_tokens}
              </div>
              {r.cache_read_tokens > 0 || cc > 0 ? (
                <div className='text-[10.5px]'>
                  {r.cache_read_tokens > 0 ? (
                    <span className='text-[#12a150] dark:text-[#45d483]'>读 {r.cache_read_tokens}</span>
                  ) : null}
                  {cc > 0 ? (
                    <span className='ml-1.5 text-[#c4841d] dark:text-[#f7b750]'>
                      写 {cc}
                      {(r.cache_create_1h_tokens ?? 0) > 0 ? `(1h:${r.cache_create_1h_tokens})` : ''}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        },
      },
      {
        id: 'cache_hit',
        header: '命中率',
        cell: ({ row }) => {
          const r = row.original
          const cc = r.cache_create_tokens ?? 0
          const totalIn = r.input_tokens + r.cache_read_tokens + cc
          if (totalIn <= 0) {
            return <span className='text-xs text-muted-foreground'>—</span>
          }
          if (r.cache_read_tokens <= 0) {
            return (
              <span className='rounded-full bg-muted/70 px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground'>
                首轮
              </span>
            )
          }
          const pct = (r.cache_read_tokens / totalIn) * 100
          const cls =
            pct >= 90 ? 'pill-soft-ok' : pct >= 70 ? 'pill-soft-warn' : 'pill-soft-bad'
          return (
            <span className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${cls}`}>
              {pct.toFixed(1)}%
            </span>
          )
        },
      },
      {
        id: 'cost',
        header: '费用',
        cell: ({ row }) => (
          <span className='font-mono text-xs font-semibold tabular-nums'>
            {formatUsd(row.original.cost_usd)}
          </span>
        ),
      },
    ],
    [],
  )

  const table = useReactTable({
    data: logs,
    columns,
    state: { pagination },
    onPaginationChange: setPagination,
    autoResetPageIndex: false,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  })

  const pageCount = Math.max(1, table.getPageCount())
  const startRow = logs.length === 0 ? 0 : pagination.pageIndex * pagination.pageSize + 1
  const endRow = Math.min(logs.length, (pagination.pageIndex + 1) * pagination.pageSize)

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>日志</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            逐条请求记录，支持筛选、导出与查看详情（当前匹配 {logs.length} 条）
          </p>
        </div>
        <div className='flex items-center gap-2'>
          <Button
            variant='secondary'
            size='sm'
            className='h-9 gap-1.5 rounded-xl bg-card px-3 text-xs font-medium shadow-sm ring-1 ring-border/60 hover:bg-muted'
            onClick={() => void load(false)}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant='secondary'
                size='sm'
                disabled={exporting}
                className='h-9 gap-1.5 rounded-xl bg-card px-3.5 text-xs font-medium shadow-sm ring-1 ring-border/60 hover:bg-muted'
              >
                <Download className='h-3.5 w-3.5' />
                {exporting ? '导出中...' : '导出'}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end'>
              <DropdownMenuItem onClick={() => void handleExport('csv')}>导出 CSV（最多 2000 条）</DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExport('json')}>导出 JSON（最多 2000 条）</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Active Sessions 5m Strip */}
      <div className='surface-card px-5 py-4'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <div className='flex items-center gap-2 text-xs font-medium'>
            <Users className='h-3.5 w-3.5 text-primary' />
            <span>活跃 Session</span>
            <span className='text-muted-foreground'>{activeSessions.length} 个 Session，5 分钟内</span>
          </div>
          {session ? (
            <button
              type='button'
              onClick={() => setSession('')}
              className='pill-soft-primary inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium'
            >
              筛选中: {session}
              <X className='h-3 w-3' />
            </button>
          ) : null}
        </div>
        {activeSessions.length === 0 ? (
          <div className='mt-2.5 text-xs text-muted-foreground'>暂无活跃 Session</div>
        ) : (
          <div className='mt-3 flex flex-wrap gap-2'>
            {activeSessions.map((s) => {
              const active = session === s.session_id
              return (
                <button
                  key={s.session_id}
                  type='button'
                  onClick={() => setSession(active ? '' : s.session_id)}
                  className={`inline-flex items-center gap-2 rounded-xl px-3 py-1.5 text-xs transition-all ${
                    active
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'bg-muted/50 text-foreground hover:bg-muted'
                  }`}
                >
                  <span className='max-w-[140px] truncate font-mono font-medium'>{s.session_id}</span>
                  <span className={`text-[10.5px] ${active ? 'text-primary-foreground/80' : 'text-muted-foreground'}`}>
                    {s.requests}次 · {formatTime(s.last_ts_ms)}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Filters */}
      <div className='flex flex-wrap items-center justify-between gap-2.5'>
        <div className='flex flex-wrap items-center gap-2'>
          <div className='inline-flex gap-1 rounded-xl bg-card p-1 shadow-sm ring-1 ring-border/60'>
            {KIND_OPTIONS.map((item) => (
              <button
                key={item.id}
                type='button'
                onClick={() => setKind(item.id)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                  kind === item.id ? 'pill-soft-primary' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className='inline-flex gap-1 rounded-xl bg-card p-1 shadow-sm ring-1 ring-border/60'>
            {PROTO_OPTIONS.map((item) => (
              <button
                key={item.id}
                type='button'
                onClick={() => setProtocol(item.id)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                  protocol === item.id ? 'pill-soft-primary' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <div className='relative w-full sm:w-72'>
          <Search className='absolute top-2.5 left-3 h-4 w-4 text-muted-foreground' />
          <Input
            placeholder='搜索 session / request / 模型 / 节点 / 错误...'
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className='h-9 rounded-xl border-transparent bg-card pl-9 text-xs shadow-sm ring-1 ring-border/60 focus-visible:ring-primary/30'
          />
        </div>
      </div>

      {/* Table */}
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
                    {loading ? '加载中...' : '暂无数据'}
                  </TableCell>
                </TableRow>
              ) : (
                table.getRowModel().rows.map((row) => (
                  <TableRow
                    key={row.id}
                    className='cursor-pointer border-border/40 hover:bg-muted/40'
                    onClick={() => setSelected(row.original)}
                  >
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id} className='px-4 py-3'>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        {/* Pagination Bar */}
        <div className='flex flex-wrap items-center justify-between gap-3 border-t border-border/50 px-5 py-3 text-xs'>
          <div className='flex flex-wrap items-center gap-3 text-muted-foreground'>
            <span className='tabular-nums'>
              共 <strong className='font-medium text-foreground'>{logs.length}</strong> 条 · 当前{' '}
              <strong className='font-medium text-foreground'>
                {startRow}–{endRow}
              </strong>
            </span>
            <div className='inline-flex items-center gap-1.5'>
              <span>每页</span>
              <div className='inline-flex gap-0.5 rounded-lg bg-muted/60 p-0.5'>
                {PAGE_SIZE_OPTIONS.map((size) => (
                  <button
                    key={size}
                    type='button'
                    onClick={() => setPagination({ pageIndex: 0, pageSize: size })}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors ${
                      pagination.pageSize === size
                        ? 'bg-card text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {size}
                  </button>
                ))}
              </div>
              <span>条</span>
            </div>
          </div>

          <div className='flex items-center gap-1.5'>
            <Button
              variant='secondary'
              size='icon'
              className='h-8 w-8 rounded-lg'
              disabled={!table.getCanPreviousPage()}
              onClick={() => table.setPageIndex(0)}
              title='首页'
            >
              <ChevronsLeft className='h-3.5 w-3.5' />
            </Button>
            <Button
              variant='secondary'
              size='icon'
              className='h-8 w-8 rounded-lg'
              disabled={!table.getCanPreviousPage()}
              onClick={() => table.previousPage()}
              title='上一页'
            >
              <ChevronLeft className='h-3.5 w-3.5' />
            </Button>
            <span className='min-w-[76px] text-center text-[11.5px] font-medium tabular-nums'>
              {pagination.pageIndex + 1} / {pageCount} 页
            </span>
            <Button
              variant='secondary'
              size='icon'
              className='h-8 w-8 rounded-lg'
              disabled={!table.getCanNextPage()}
              onClick={() => table.nextPage()}
              title='下一页'
            >
              <ChevronRight className='h-3.5 w-3.5' />
            </Button>
            <Button
              variant='secondary'
              size='icon'
              className='h-8 w-8 rounded-lg'
              disabled={!table.getCanNextPage()}
              onClick={() => table.setPageIndex(pageCount - 1)}
              title='末页'
            >
              <ChevronsRight className='h-3.5 w-3.5' />
            </Button>
          </div>
        </div>
      </div>

      <Sheet open={Boolean(selected)} onOpenChange={(v) => !v && setSelected(null)}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>请求详情</SheetTitle>
            <SheetDescription className='font-mono text-xs'>{selected?.request_id}</SheetDescription>
          </SheetHeader>
          {selected ? (
            <div className='mt-5 space-y-4'>
              <div className='grid grid-cols-2 gap-2.5 text-xs'>
                <div className='rounded-xl bg-muted/45 p-3'>
                  <div className='text-muted-foreground'>协议 / 费用</div>
                  <div className='mt-1 font-mono font-semibold'>
                    {selected.protocol || 'anthropic'} · {formatUsd(selected.cost_usd)}
                  </div>
                </div>
                <div className='rounded-xl bg-muted/45 p-3'>
                  <div className='text-muted-foreground'>模式 / 粘性</div>
                  <div className='mt-1 font-medium'>
                    {selected.is_stream ? '流式 SSE' : '非流式'} · {selected.sticky_hit ? '粘性命中' : '新选号'}
                  </div>
                </div>
                <div className='rounded-xl bg-muted/45 p-3'>
                  <div className='text-muted-foreground'>TTFT / 总耗时</div>
                  <div className='mt-1 font-mono font-semibold'>
                    {selected.ttft_ms != null ? `${selected.ttft_ms}ms` : '—'} / {selected.duration_ms}ms
                  </div>
                </div>
                <div className='rounded-xl bg-muted/45 p-3'>
                  <div className='text-muted-foreground'>缓存写（5m / 1h）</div>
                  <div className='mt-1 font-mono font-semibold'>
                    {Math.max(0, (selected.cache_create_tokens ?? 0) - (selected.cache_create_1h_tokens ?? 0))} / {selected.cache_create_1h_tokens ?? 0}
                  </div>
                </div>
              </div>
              {selected.error_message ? (
                <div className='rounded-xl bg-[#f31260]/10 p-3 text-xs text-[#d10a51] dark:text-[#f54180]'>
                  <div className='font-semibold'>
                    {selected.http_status} · {selected.error_code || 'error'}
                  </div>
                  <div className='mt-1 break-all'>{selected.error_message}</div>
                </div>
              ) : null}
              <pre className='max-h-[60vh] overflow-auto rounded-2xl bg-muted/50 p-4 font-mono text-[11px] leading-relaxed'>
                {JSON.stringify(selected, null, 2)}
              </pre>
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  )
}
