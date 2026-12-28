import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table'
import { RefreshCw, Search, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { apiFetch, formatRelative, formatTime, type StickyBinding } from '@/lib/api'

export function StickyPage() {
  const [bindings, setBindings] = useState<StickyBinding[]>([])
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await apiFetch<{ bindings: StickyBinding[] }>('/api/sticky')
      setBindings(res.bindings || [])
    } catch (err) {
      toast.error(`加载粘性绑定失败：${(err as Error).message}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const removeOne = async (b: StickyBinding) => {
    try {
      const qs = new URLSearchParams({ scope_kind: b.scope_kind, session_id: b.identity_id })
      await apiFetch(`/api/sticky?${qs.toString()}`, { method: 'DELETE' })
      toast.success(`已解除绑定：${b.identity_id}`)
      void load()
    } catch (err) {
      toast.error(`解除失败：${(err as Error).message}`)
    }
  }

  const columns = useMemo<ColumnDef<StickyBinding>[]>(
    () => [
      {
        accessorKey: 'scope_kind',
        header: '级别',
        cell: ({ row }) => (
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              row.original.scope_kind === 'session' ? 'pill-soft-primary' : 'bg-muted text-muted-foreground'
            }`}
          >
            {row.original.scope_kind === 'session' ? '会话' : '机器'}
          </span>
        ),
      },
      {
        accessorKey: 'identity_id',
        header: 'Session / Machine ID',
        cell: ({ row }) => <span className='font-mono text-xs'>{row.original.identity_id}</span>,
      },
      {
        accessorKey: 'node_key',
        header: '绑定节点',
        cell: ({ row }) => (
          <div>
            <div className='text-[13px] font-medium'>{row.original.node_id}</div>
            <div className='font-mono text-[11px] text-muted-foreground'>{row.original.node_key}</div>
          </div>
        ),
      },
      {
        accessorKey: 'hits',
        header: '命中',
        cell: ({ row }) => <span className='text-xs font-medium tabular-nums'>{row.original.hits}</span>,
      },
      {
        id: 'last_seen',
        header: '最近活跃',
        cell: ({ row }) => (
          <span className='text-xs text-muted-foreground tabular-nums'>
            {formatTime(row.original.last_seen_ms)}
          </span>
        ),
      },
      {
        id: 'expires',
        header: '剩余 TTL',
        cell: ({ row }) => (
          <span className='rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums'>
            {formatRelative(row.original.expires_at_ms)}
          </span>
        ),
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) => (
          <div className='text-right'>
            <Button
              size='sm'
              variant='ghost'
              className='h-8 rounded-lg text-xs text-[#f31260] hover:bg-[#f31260]/10 hover:text-[#f31260]'
              onClick={() => removeOne(row.original)}
            >
              <Trash2 className='mr-1 h-3.5 w-3.5' />
              解绑
            </Button>
          </div>
        ),
      },
    ],
    [],
  )

  const table = useReactTable({
    data: bindings,
    columns,
    state: { globalFilter: filter },
    onGlobalFilterChange: setFilter,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  })

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>会话粘性</h2>
          <p className='mt-1 text-sm text-muted-foreground'>查看或手动解除会话与物理节点的亲和绑定</p>
        </div>
        <div className='flex items-center gap-2'>
          <div className='relative w-56'>
            <Search className='absolute top-2.5 left-3 h-4 w-4 text-muted-foreground' />
            <Input
              placeholder='搜索会话或节点...'
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className='h-9 rounded-xl border-transparent bg-card pl-9 text-xs shadow-sm ring-1 ring-border/60 focus-visible:ring-primary/30'
            />
          </div>
          <Button
            size='sm'
            variant='secondary'
            className='h-9 gap-1.5 rounded-xl bg-card px-3.5 text-xs shadow-sm ring-1 ring-border/60 hover:bg-muted'
            onClick={load}
            disabled={loading}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
        </div>
      </div>

      <div className='surface-card overflow-hidden'>
        <div className='overflow-x-auto'>
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((hg) => (
                <TableRow key={hg.id} className='border-border/50 hover:bg-transparent'>
                  {hg.headers.map((h) => (
                    <TableHead key={h.id} className='h-11 px-5 text-xs font-medium text-muted-foreground'>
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
                    暂无活跃的粘性绑定
                  </TableCell>
                </TableRow>
              ) : (
                table.getRowModel().rows.map((row) => (
                  <TableRow key={row.id} className='border-border/40 hover:bg-muted/35'>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id} className='px-5 py-3.5'>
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
    </div>
  )
}
