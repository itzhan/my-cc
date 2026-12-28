import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  Clock,
  Coins,
  Cpu,
  Gauge,
  KeyRound,
  RefreshCw,
  Server,
  TrendingDown,
  TrendingUp,
  Trophy,
  Users,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { apiFetch, formatTime, formatUsd, type UsageGroupRow, type UsageReport } from '@/lib/api'

type GroupTab = 'key' | 'model' | 'node'
type RangeKey = 'today' | '7d' | '30d' | 'month'

const RANGE_OPTIONS: { id: RangeKey; label: string; short: string }[] = [
  { id: 'today', label: '今天', short: '今日' },
  { id: '7d', label: '过去 7 天', short: '7天' },
  { id: '30d', label: '过去 30 天', short: '30天' },
  { id: 'month', label: '本月', short: '本月' },
]

function DeltaBadge({ pct }: { pct: number }) {
  const up = pct > 0
  const down = pct < 0
  const cls = up ? 'pill-soft-ok' : down ? 'pill-soft-bad' : 'bg-muted/70 text-muted-foreground'
  return (
    <span className={`inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[10.5px] font-semibold tabular-nums ${cls}`}>
      {up ? <TrendingUp className='h-3 w-3' /> : down ? <TrendingDown className='h-3 w-3' /> : null}
      {pct > 0 ? '+' : ''}
      {pct.toFixed(1)}%
    </span>
  )
}

function RankCard({
  title,
  icon,
  rows,
  emptyLabel,
  onViewAll,
}: {
  title: string
  icon: React.ReactNode
  rows: UsageGroupRow[]
  emptyLabel: string
  onViewAll: () => void
}) {
  const top = rows.slice(0, 5)
  const maxCost = Math.max(...top.map((r) => Math.max(r.cost_usd, 0)), 0)
  const maxReq = Math.max(...top.map((r) => r.requests), 0)
  return (
    <div className='surface-card flex flex-col p-5'>
      <div className='mb-4 flex items-center justify-between'>
        <div className='flex items-center gap-2'>
          <span className='text-primary'>{icon}</span>
          <h4 className='text-sm font-semibold tracking-tight'>{title}</h4>
        </div>
        <button
          type='button'
          onClick={onViewAll}
          className='text-xs font-medium text-primary hover:underline'
        >
          查看全部
        </button>
      </div>
      {top.length === 0 ? (
        <div className='flex flex-1 items-center justify-center rounded-2xl bg-muted/35 py-10 text-xs text-muted-foreground'>
          {emptyLabel}
        </div>
      ) : (
        <div className='space-y-3'>
          {top.map((r, i) => {
            const pct = maxCost > 0 ? (r.cost_usd / maxCost) * 100 : maxReq > 0 ? (r.requests / maxReq) * 100 : 0
            return (
              <div key={r.key} className='space-y-1.5'>
                <div className='flex items-center justify-between gap-2 text-xs'>
                  <div className='flex min-w-0 items-center gap-2'>
                    <span className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold tabular-nums ${i === 0 ? 'pill-soft-primary' : 'bg-muted text-muted-foreground'}`}>
                      {i + 1}
                    </span>
                    <span className='truncate font-mono font-medium'>{r.label || r.key}</span>
                  </div>
                  <div className='shrink-0 font-mono text-[11px] tabular-nums'>
                    <span className='font-semibold'>{formatUsd(r.cost_usd)}</span>
                    <span className='ml-1.5 text-muted-foreground'>{r.requests}次</span>
                  </div>
                </div>
                <Progress value={Math.min(100, pct)} className='h-1.5 bg-muted' />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function UsagePage() {
  const [usage, setUsage] = useState<UsageReport | null>(null)
  const [range, setRange] = useState<RangeKey>('today')
  const [tab, setTab] = useState<GroupTab>('model')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async (targetRange: RangeKey, silent = false) => {
    if (!silent) setRefreshing(true)
    try {
      const res = await apiFetch<{ ok: boolean; usage: UsageReport }>(`/api/usage?range=${targetRange}`)
      setUsage(res.usage)
    } catch (err) {
      if (!silent) toast.error(`加载计费统计失败：${(err as Error).message}`)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load(range, true)
    const id = setInterval(() => void load(range, true), 8000)
    return () => clearInterval(id)
  }, [load, range])

  const totalInputAll =
    (usage?.total_input_tokens ?? 0) +
    (usage?.total_cache_read_tokens ?? 0) +
    (usage?.total_cache_create_tokens ?? 0)
  const cacheHitPct =
    totalInputAll > 0
      ? Math.round(((usage?.total_cache_read_tokens ?? 0) / totalInputAll) * 100)
      : 0
  const warmHitPct =
    usage?.warm_cache_hit_pct != null && Number.isFinite(usage.warm_cache_hit_pct)
      ? usage.warm_cache_hit_pct
      : null
  const warmReqs = usage?.warm_requests ?? 0
  const totalTokens =
    (usage?.total_input_tokens ?? 0) +
    (usage?.total_output_tokens ?? 0) +
    (usage?.total_cache_read_tokens ?? 0) +
    (usage?.total_cache_create_tokens ?? 0)

  const rows: UsageGroupRow[] =
    tab === 'model'
      ? usage?.by_model || []
      : tab === 'key'
        ? usage?.by_key || []
        : usage?.by_node || []

  const seriesData = (usage?.series || []).map((p) => ({
    bucket: p.bucket,
    requests: p.requests,
    errors: p.errors,
    cost: Number((p.cost_usd || 0).toFixed(5)),
  }))

  const activeRangeLabel = RANGE_OPTIONS.find((r) => r.id === range)?.label || '今天'
  const activeSessions = usage?.active_sessions || []

  return (
    <div className='space-y-6'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>计费与统计</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            基于 PostgreSQL 持久化记录统计等效 USD 消费、趋势曲线、活跃会话与多维排行榜
          </p>
        </div>
        <Button
          size='sm'
          variant='secondary'
          disabled={refreshing}
          className='h-9 gap-1.5 rounded-xl bg-card px-3.5 text-xs font-medium shadow-sm ring-1 ring-border/60 hover:bg-muted'
          onClick={() => void load(range, false)}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          刷新报表
        </Button>
      </div>

      {/* Top 5 KPIs matching vm2api */}
      <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-5'>
        <div className='surface-card surface-card-hover p-5'>
          <div className='flex items-center justify-between text-[12.5px] font-medium text-muted-foreground'>
            <span>活跃 Session</span>
            <Users className='h-4 w-4 text-primary' />
          </div>
          <div className='mt-2 text-[26px] leading-tight font-semibold tracking-tight tabular-nums'>
            {activeSessions.length}
          </div>
          <p className='mt-2 text-[11.5px] text-muted-foreground'>5 分钟内有请求活动</p>
        </div>

        <div className='surface-card surface-card-hover p-5'>
          <div className='flex items-center justify-between text-[12.5px] font-medium text-muted-foreground'>
            <span>RPM</span>
            <Gauge className='h-4 w-4 text-[#006fee]' />
          </div>
          <div className='mt-2 text-[26px] leading-tight font-semibold tracking-tight tabular-nums'>
            {usage?.rpm_1m ?? 0}
          </div>
          <p className='mt-2 text-[11.5px] text-muted-foreground'>最近 1 分钟请求数</p>
        </div>

        <div className='surface-card surface-card-hover p-5'>
          <div className='flex items-center justify-between text-[12.5px] font-medium text-muted-foreground'>
            <span>今日请求</span>
            <Activity className='h-4 w-4 text-[#17c964]' />
          </div>
          <div className='mt-2 flex items-baseline gap-2'>
            <span className='text-[26px] leading-tight font-semibold tracking-tight tabular-nums'>
              {(usage?.today_requests ?? 0).toLocaleString()}
            </span>
          </div>
          <div className='mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground'>
            <DeltaBadge pct={usage?.req_delta_pct ?? 0} />
            <span>较昨日同期 ({usage?.yesterday_requests ?? 0})</span>
          </div>
        </div>

        <div className='surface-card surface-card-hover p-5'>
          <div className='flex items-center justify-between text-[12.5px] font-medium text-muted-foreground'>
            <span>今日消费</span>
            <Coins className='h-4 w-4 text-[#f5a524]' />
          </div>
          <div className='mt-2 text-[26px] leading-tight font-semibold tracking-tight tabular-nums'>
            {formatUsd(usage?.today_cost_usd)}
          </div>
          <div className='mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground'>
            <DeltaBadge pct={usage?.cost_delta_pct ?? 0} />
            <span>较昨日同期</span>
          </div>
        </div>

        <div className='surface-card surface-card-hover p-5'>
          <div className='flex items-center justify-between text-[12.5px] font-medium text-muted-foreground'>
            <span>平均响应时间</span>
            <Clock className='h-4 w-4 text-muted-foreground' />
          </div>
          <div className='mt-2 text-[26px] leading-tight font-semibold tracking-tight tabular-nums'>
            {usage?.avg_duration_ms ? `${Math.round(usage.avg_duration_ms)}ms` : '0ms'}
          </div>
          <p className='mt-2 text-[11.5px] text-muted-foreground'>{activeRangeLabel}均值</p>
        </div>
      </div>

      {/* Time-range & Trend section */}
      <div className='surface-card p-6'>
        <div className='mb-5 flex flex-wrap items-center justify-between gap-3'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>使用统计</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              {activeRangeLabel}消耗汇总 · 总体缓存命中率 {cacheHitPct}% · 非首轮命中率{' '}
              {warmHitPct != null ? `${warmHitPct.toFixed(1)}%` : '—'}
            </p>
          </div>
          <div className='inline-flex gap-1 rounded-xl bg-muted/60 p-1'>
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type='button'
                onClick={() => setRange(opt.id)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                  range === opt.id
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className='mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
          <div className='rounded-2xl bg-muted/40 px-4 py-3.5'>
            <div className='text-xs text-muted-foreground'>总消耗金额</div>
            <div className='mt-1 text-xl font-semibold tracking-tight tabular-nums'>
              {formatUsd(usage?.total_cost_usd)}
            </div>
          </div>
          <div className='rounded-2xl bg-muted/40 px-4 py-3.5'>
            <div className='text-xs text-muted-foreground'>总 API 调用次数</div>
            <div className='mt-1 text-xl font-semibold tracking-tight tabular-nums'>
              {(usage?.total_requests ?? 0).toLocaleString()}
              <span className='ml-2 text-xs font-normal text-muted-foreground'>
                成功 {usage?.total_ok ?? 0} · 失败 {usage?.total_errors ?? 0}
              </span>
            </div>
          </div>
          <div className='rounded-2xl bg-muted/40 px-4 py-3.5'>
            <div className='text-xs text-muted-foreground'>总 Token 数</div>
            <div className='mt-1 text-xl font-semibold tracking-tight tabular-nums'>
              {totalTokens.toLocaleString()}
            </div>
          </div>
          <div className='rounded-2xl bg-muted/40 px-4 py-3.5'>
            <div className='text-xs text-muted-foreground'>非首轮缓存命中率</div>
            <div
              className={`mt-1 text-xl font-semibold tracking-tight tabular-nums ${
                warmHitPct == null
                  ? ''
                  : warmHitPct >= 90
                    ? 'text-[#12a150] dark:text-[#45d483]'
                    : warmHitPct >= 70
                      ? 'text-[#c4841d] dark:text-[#f7b750]'
                      : 'text-[#f31260]'
              }`}
            >
              {warmHitPct != null ? `${warmHitPct.toFixed(1)}%` : '—'}
              <span className='ml-2 text-xs font-normal text-muted-foreground'>
                {warmReqs} 轮非首轮
              </span>
            </div>
          </div>
        </div>

        <div className='grid gap-5 lg:grid-cols-3'>
          <div className='h-[240px] lg:col-span-2'>
            {seriesData.length === 0 ? (
              <div className='flex h-full items-center justify-center rounded-2xl bg-muted/35 text-sm text-muted-foreground'>
                暂无统计数据
              </div>
            ) : (
              <ResponsiveContainer width='100%' height='100%'>
                <BarChart data={seriesData} margin={{ top: 6, right: 6, left: -12, bottom: 0 }}>
                  <CartesianGrid strokeDasharray='4 4' vertical={false} stroke='rgba(113,113,122,0.14)' />
                  <XAxis dataKey='bucket' axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#71717a' }} />
                  <YAxis yAxisId='left' allowDecimals={false} axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#71717a' }} />
                  <YAxis yAxisId='right' orientation='right' axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#71717a' }} tickFormatter={(v) => `$${v}`} />
                  <RechartsTooltip
                    formatter={(val: unknown, name: unknown) => [
                      name === 'cost' ? formatUsd(Number(val)) : String(val),
                      name === 'cost' ? '费用' : name === 'errors' ? '错误' : '请求',
                    ]}
                    contentStyle={{
                      background: 'var(--popover)',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      boxShadow: '0 8px 24px -8px rgba(0,0,0,0.15)',
                      fontSize: '12px',
                    }}
                  />
                  <Bar yAxisId='left' dataKey='requests' fill='#006fee' radius={[6, 6, 2, 2]} maxBarSize={36} />
                  <Bar yAxisId='left' dataKey='errors' fill='#f31260' radius={[6, 6, 2, 2]} maxBarSize={36} />
                  <Bar yAxisId='right' dataKey='cost' fill='#17c964' radius={[6, 6, 2, 2]} maxBarSize={24} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>

          <div className='space-y-2.5 text-xs'>
            <div className='text-xs font-semibold text-muted-foreground'>Token 结构汇总（{activeRangeLabel}）</div>
            {[
              { label: '常规输入（input）', val: usage?.total_input_tokens ?? 0, cls: 'bg-primary' },
              { label: '模型输出（output）', val: usage?.total_output_tokens ?? 0, cls: 'bg-[#7828c8]' },
              { label: '缓存读取（0.1×）', val: usage?.total_cache_read_tokens ?? 0, cls: 'bg-[#17c964]' },
              {
                label: '缓存创建 5m（1.25×）',
                val: Math.max(0, (usage?.total_cache_create_tokens ?? 0) - (usage?.total_cache_create_1h_tokens ?? 0)),
                cls: 'bg-[#f5a524]',
              },
              { label: '缓存创建 1h（2.0×）', val: usage?.total_cache_create_1h_tokens ?? 0, cls: 'bg-[#f31260]' },
            ].map((item) => (
              <div key={item.label} className='flex items-center justify-between rounded-xl bg-muted/45 px-3.5 py-2.5'>
                <span className='flex items-center gap-2 text-muted-foreground'>
                  <span className={`h-2 w-2 rounded-full ${item.cls}`} />
                  {item.label}
                </span>
                <span className='font-mono font-semibold tabular-nums'>{item.val.toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Leaderboards */}
      <div className='space-y-3'>
        <div className='flex items-center justify-between'>
          <div className='flex items-center gap-2'>
            <Trophy className='h-4 w-4 text-[#f5a524]' />
            <h3 className='text-[15px] font-semibold tracking-tight'>排行榜</h3>
            <span className='rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground'>
              {activeRangeLabel}
            </span>
          </div>
        </div>
        <div className='grid gap-4 lg:grid-cols-3'>
          <RankCard
            title='密钥排行'
            icon={<KeyRound className='h-4 w-4' />}
            rows={usage?.by_key || []}
            emptyLabel={`${activeRangeLabel}暂无数据`}
            onViewAll={() => setTab('key')}
          />
          <RankCard
            title='节点排行'
            icon={<Server className='h-4 w-4' />}
            rows={usage?.by_node || []}
            emptyLabel={`${activeRangeLabel}暂无数据`}
            onViewAll={() => setTab('node')}
          />
          <RankCard
            title='模型排行'
            icon={<Cpu className='h-4 w-4' />}
            rows={usage?.by_model || []}
            emptyLabel={`${activeRangeLabel}暂无数据`}
            onViewAll={() => setTab('model')}
          />
        </div>
      </div>

      {/* Active Sessions */}
      <div className='surface-card p-6'>
        <div className='mb-4 flex items-center justify-between'>
          <div className='flex items-center gap-2'>
            <Users className='h-4 w-4 text-primary' />
            <h3 className='text-[15px] font-semibold tracking-tight'>活跃 Session</h3>
            <span className='rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground'>
              {activeSessions.length} 个 · 5 分钟内
            </span>
          </div>
        </div>
        {activeSessions.length === 0 ? (
          <div className='rounded-2xl bg-muted/35 py-8 text-center text-sm text-muted-foreground'>
            暂无活跃 Session
          </div>
        ) : (
          <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-3'>
            {activeSessions.map((s) => (
              <div key={s.session_id} className='rounded-2xl bg-muted/40 px-4 py-3 text-xs'>
                <div className='flex items-center justify-between gap-2'>
                  <span className='truncate font-mono font-semibold'>{s.session_id}</span>
                  <span className='pill-soft-ok shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium tabular-nums'>
                    {s.requests} 次
                  </span>
                </div>
                <div className='mt-1.5 flex items-center justify-between text-[11px] text-muted-foreground'>
                  <span className='truncate font-mono'>{s.node_key} · {s.model}</span>
                  <span className='shrink-0 tabular-nums'>{formatTime(s.last_ts_ms)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Detailed Dimension Table */}
      <div className='surface-card overflow-hidden'>
        <div className='flex flex-wrap items-center justify-between gap-3 border-b border-border/50 px-6 py-4'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>分维度账单明细</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              按密钥、模型或物理节点聚合（{activeRangeLabel}）
            </p>
          </div>
          <div className='inline-flex gap-1 rounded-xl bg-muted/60 p-1'>
            {[
              { id: 'key' as const, label: '密钥', icon: <KeyRound className='h-3.5 w-3.5' /> },
              { id: 'model' as const, label: '模型', icon: <Cpu className='h-3.5 w-3.5' /> },
              { id: 'node' as const, label: '节点', icon: <Server className='h-3.5 w-3.5' /> },
            ].map((item) => (
              <button
                key={item.id}
                type='button'
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                  tab === item.id
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {item.icon}
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className='overflow-x-auto'>
          <Table>
            <TableHeader>
              <TableRow className='border-border/50 hover:bg-transparent'>
                <TableHead className='h-10 px-5 text-xs font-medium text-muted-foreground'>
                  {tab === 'model' ? '模型' : tab === 'key' ? '密钥' : '节点'}
                </TableHead>
                <TableHead className='h-10 px-5 text-right text-xs font-medium text-muted-foreground'>请求 / 失败</TableHead>
                <TableHead className='h-10 px-5 text-right text-xs font-medium text-muted-foreground'>平均 TTFT</TableHead>
                <TableHead className='h-10 px-5 text-right text-xs font-medium text-muted-foreground'>输入 / 输出</TableHead>
                <TableHead className='h-10 px-5 text-right text-xs font-medium text-muted-foreground'>缓存读 / 写</TableHead>
                <TableHead className='h-10 px-5 text-right text-xs font-medium text-muted-foreground'>等效费用</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={6} className='h-24 text-center text-sm text-muted-foreground'>
                    加载中...
                  </TableCell>
                </TableRow>
              ) : rows.length === 0 ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={6} className='h-24 text-center text-sm text-muted-foreground'>
                    {activeRangeLabel}暂无统计数据
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((r) => (
                  <TableRow key={r.key} className='border-border/40 hover:bg-muted/35'>
                    <TableCell className='px-5 py-3'>
                      <div className='font-mono text-xs font-medium'>{r.label || r.key}</div>
                      {r.label && r.label !== r.key ? (
                        <div className='font-mono text-[10.5px] text-muted-foreground'>{r.key}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className='px-5 py-3 text-right text-xs tabular-nums'>
                      <span className='font-medium'>{r.requests}</span>
                      {r.errors > 0 ? (
                        <span className='ml-1.5 text-[#f31260]'>/ {r.errors}</span>
                      ) : (
                        <span className='ml-1.5 text-muted-foreground'>/ 0</span>
                      )}
                    </TableCell>
                    <TableCell className='px-5 py-3 text-right text-xs tabular-nums text-muted-foreground'>
                      {r.avg_ttft_ms > 0 ? `${Math.round(r.avg_ttft_ms)}ms` : '—'}
                    </TableCell>
                    <TableCell className='px-5 py-3 text-right font-mono text-xs tabular-nums'>
                      {r.input_tokens.toLocaleString()} / {r.output_tokens.toLocaleString()}
                    </TableCell>
                    <TableCell className='px-5 py-3 text-right font-mono text-xs tabular-nums'>
                      <span className='text-[#12a150] dark:text-[#45d483]'>
                        {r.cache_read_tokens.toLocaleString()}
                      </span>
                      <span className='mx-1 text-muted-foreground'>/</span>
                      <span className='text-[#c4841d] dark:text-[#f7b750]'>
                        {r.cache_create_tokens.toLocaleString()}
                      </span>
                    </TableCell>
                    <TableCell className='px-5 py-3 text-right font-mono text-xs font-semibold tabular-nums'>
                      {formatUsd(r.cost_usd)}
                    </TableCell>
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
