import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Copy,
  Cpu,
  Gauge,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Server,
} from 'lucide-react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { toast } from 'sonner'
import type { PageId } from '@/components/command-palette'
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
import {
  apiFetch,
  formatDuration,
  formatRelative,
  formatTime,
  type LiveResponse,
  type OverviewResponse,
} from '@/lib/api'

function fmtMs(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v <= 0) return '—'
  if (v >= 1000) return `${(v / 1000).toFixed(2)}s`
  return `${Math.round(v)}ms`
}

function fmtPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${v.toFixed(1)}%`
}

export function OverviewPage({
  live,
  onNavigate,
  onOpenLogs,
}: {
  live: LiveResponse | null
  onNavigate: (page: PageId) => void
  onOpenLogs: (kind: string) => void
}) {
  const [ov, setOv] = useState<OverviewResponse | null>(null)
  const [loading, setLoading] = useState(false)

  const loadOverview = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const data = await apiFetch<OverviewResponse>('/api/overview')
      setOv(data)
    } catch (err) {
      if (!silent) toast.error(`获取总览失败：${(err as Error).message}`)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadOverview(true)
    const id = setInterval(() => void loadOverview(true), 4000)
    return () => clearInterval(id)
  }, [loadOverview])

  const connected = live?.connected_nodes || []
  const schedNodes = live?.scheduler?.nodes || []
  const metrics = live?.metrics
  const connMap = new Map(connected.map((n) => [n.node_key, n]))

  const health = ov?.node_health ?? {
    healthy: 0,
    available: 0,
    warning: 0,
    limited: 0,
    auth_invalid: 0,
    unused: 0,
    online: connected.length,
    total: schedNodes.length,
  }
  const sys = ov?.system ?? { cpu_pct: 0, mem_pct: 0, process_mb: 0 }
  const quota = ov?.quota ?? {
    valid_count: 0,
    total_count: schedNodes.length,
    online_count: connected.length,
    in_flight: live?.scheduler?.active_leases ?? 0,
    max_concurrency: 0,
    util_5h_avg_pct: null,
    util_5h_peak_pct: null,
    reset_5h_at_ms: null,
    util_7d_avg_pct: null,
    util_7d_peak_pct: null,
    reset_7d_at_ms: null,
  }
  const sla = ov?.sla_1h

  const chartData = (metrics?.series || []).map((p) => ({
    time: formatTime(p.ts_ms),
    requests: p.requests,
    errors: p.errors,
  }))

  const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/node`
  const joinCmd = `NODE_ID=macmini-01 GATEWAY_URL=${wsUrl} NODE_TOKEN=<你的NODE_TOKEN> NODE_DRIVER=claude npm run start:node-agent`

  const copyJoin = async () => {
    await navigator.clipboard.writeText(joinCmd)
    toast.success('已复制节点接入命令')
  }

  const healthTiles = [
    { label: '健康', value: health.healthy, cls: 'pill-soft-ok', dot: 'bg-[#17c964]' },
    { label: '可用', value: health.available, cls: 'pill-soft-primary', dot: 'bg-[#006fee]' },
    { label: '警告', value: health.warning, cls: 'pill-soft-warn', dot: 'bg-[#f5a524]' },
    { label: '限制', value: health.limited, cls: 'pill-soft-warn', dot: 'bg-[#f59e0b]' },
    { label: '无效凭证', value: health.auth_invalid, cls: 'pill-soft-bad', dot: 'bg-[#f31260]' },
    { label: '未使用', value: health.unused, cls: 'bg-muted/70 text-muted-foreground', dot: 'bg-zinc-400' },
  ]

  const req1h = sla?.requests ?? 0
  const ok1h = sla?.ok ?? 0
  const err1h = sla?.errors ?? 0

  return (
    <div className='space-y-6'>
      {/* Header */}
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>总览</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            集群健康、节点可用性与近 1 小时服务质量 · 运行 {formatDuration(ov?.uptime_ms ?? live?.uptime_ms ?? 0)}
          </p>
        </div>
        <div className='flex items-center gap-2'>
          <Button
            variant='secondary'
            size='sm'
            disabled={loading}
            className='h-9 gap-1.5 rounded-xl bg-card px-3 text-xs font-medium shadow-sm ring-1 ring-border/60 hover:bg-muted'
            onClick={() => void loadOverview(false)}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
          <Button
            variant='secondary'
            size='sm'
            className='h-9 rounded-xl bg-card px-3.5 text-xs font-medium shadow-sm ring-1 ring-border/60 hover:bg-muted'
            onClick={() => onNavigate('usage')}
          >
            计费统计
          </Button>
          <Button
            size='sm'
            className='h-9 gap-1.5 rounded-xl bg-primary px-4 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
            onClick={() => onNavigate('playground')}
          >
            发起测试
            <ArrowRight className='h-3.5 w-3.5' />
          </Button>
        </div>
      </div>

      {/* Node Health Strip + Host Resources */}
      <div className='grid gap-4 xl:grid-cols-12'>
        <div className='surface-card p-5 xl:col-span-7'>
          <div className='grid grid-cols-3 gap-3 sm:grid-cols-6'>
            {healthTiles.map((t) => (
              <div
                key={t.label}
                className='rounded-2xl bg-muted/45 px-3 py-3 text-center transition-colors hover:bg-muted/70'
              >
                <div className='text-[22px] leading-tight font-semibold tracking-tight tabular-nums'>
                  {t.value}
                </div>
                <div className='mt-1.5 flex items-center justify-center gap-1.5 text-[11px] font-medium text-muted-foreground'>
                  <span className={`h-1.5 w-1.5 rounded-full ${t.dot}`} />
                  {t.label}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className='surface-card flex flex-col justify-center p-5 xl:col-span-5'>
          <div className='grid grid-cols-2 gap-3 sm:grid-cols-4'>
            <div className='rounded-2xl bg-muted/45 px-3 py-2.5'>
              <div className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
                <Activity className='h-3.5 w-3.5' />
                活跃
              </div>
              <div className='mt-1 truncate text-sm font-semibold tabular-nums'>
                {sla?.active_sessions?.length
                  ? `${sla.active_sessions.length} 会话`
                  : quota.online_count > 0
                    ? `${quota.in_flight} 并发`
                    : '未指定'}
              </div>
            </div>
            <div className='rounded-2xl bg-muted/45 px-3 py-2.5'>
              <div className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
                <Cpu className='h-3.5 w-3.5' />
                CPU
              </div>
              <div className='mt-1 text-sm font-semibold tabular-nums'>{sys.cpu_pct.toFixed(1)}%</div>
            </div>
            <div className='rounded-2xl bg-muted/45 px-3 py-2.5'>
              <div className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
                <MemoryStick className='h-3.5 w-3.5' />
                内存
              </div>
              <div className='mt-1 text-sm font-semibold tabular-nums'>{sys.mem_pct.toFixed(1)}%</div>
            </div>
            <div className='rounded-2xl bg-muted/45 px-3 py-2.5'>
              <div className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
                <HardDrive className='h-3.5 w-3.5' />
                进程
              </div>
              <div className='mt-1 text-sm font-semibold tabular-nums'>{sys.process_mb.toFixed(0)}MB</div>
            </div>
          </div>
        </div>
      </div>

      {/* Pool Quota Summary */}
      <div className='surface-card p-6'>
        <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>号池额度</h3>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              {quota.valid_count} 台有效节点 / 共 {quota.total_count} · 无效与停用不计 · 默认号池{' '}
              <span className='font-mono'>{ov?.default_pool_id || live?.default_pool_id || 'default'}</span>
            </p>
          </div>
          <span className={`rounded-full px-3 py-1 text-[11.5px] font-medium ${quota.online_count > 0 ? 'pill-soft-ok' : 'pill-soft-warn'}`}>
            在线 {quota.online_count} / {quota.total_count} · 并发 {quota.in_flight} / {quota.max_concurrency}
          </span>
        </div>

        <div className='grid gap-4 md:grid-cols-2 xl:grid-cols-4'>
          <div className='rounded-2xl bg-muted/40 p-4'>
            <div className='flex items-center justify-between text-xs'>
              <span className='font-medium text-muted-foreground'>5h 窗口</span>
              <span className='font-semibold tabular-nums'>
                {quota.util_5h_avg_pct != null ? `${quota.util_5h_avg_pct.toFixed(1)}%` : '—'}
              </span>
            </div>
            <Progress value={Math.min(100, quota.util_5h_avg_pct ?? 0)} className='mt-2.5 h-2 bg-background/80' />
            <p className='mt-2 text-[11px] text-muted-foreground tabular-nums'>
              {quota.valid_count === 0
                ? '无有效节点凭证'
                : `均值 ${fmtPct(quota.util_5h_avg_pct)} · 峰值 ${fmtPct(quota.util_5h_peak_pct)}${
                    quota.reset_5h_at_ms ? ` · 重置 ${formatRelative(quota.reset_5h_at_ms)}` : ''
                  }`}
            </p>
          </div>

          <div className='rounded-2xl bg-muted/40 p-4'>
            <div className='flex items-center justify-between text-xs'>
              <span className='font-medium text-muted-foreground'>7d 窗口</span>
              <span className='font-semibold tabular-nums'>
                {quota.util_7d_avg_pct != null ? `${quota.util_7d_avg_pct.toFixed(1)}%` : '—'}
              </span>
            </div>
            <Progress value={Math.min(100, quota.util_7d_avg_pct ?? 0)} className='mt-2.5 h-2 bg-background/80' />
            <p className='mt-2 text-[11px] text-muted-foreground tabular-nums'>
              {quota.valid_count === 0
                ? '无有效节点凭证'
                : `均值 ${fmtPct(quota.util_7d_avg_pct)} · 峰值 ${fmtPct(quota.util_7d_peak_pct)}${
                    quota.reset_7d_at_ms ? ` · 重置 ${formatRelative(quota.reset_7d_at_ms)}` : ''
                  }`}
            </p>
          </div>

          <div className='rounded-2xl bg-muted/40 p-4'>
            <div className='flex items-center justify-between text-xs'>
              <span className='font-medium text-muted-foreground'>可用节点 / 在线</span>
              <span className='font-semibold tabular-nums'>
                {health.available} / {quota.total_count}
              </span>
            </div>
            <Progress
              value={quota.total_count > 0 ? Math.min(100, (health.available / quota.total_count) * 100) : 0}
              className='mt-2.5 h-2 bg-background/80'
            />
            <p className='mt-2 text-[11px] text-muted-foreground tabular-nums'>
              在线 {quota.online_count} / {quota.total_count} · 5h 峰值 {fmtPct(quota.util_5h_peak_pct)}
            </p>
          </div>

          <div className='rounded-2xl bg-muted/40 p-4'>
            <div className='flex items-center justify-between text-xs'>
              <span className='font-medium text-muted-foreground'>
                近 1h 请求 · 非首轮缓存 {fmtPct(sla?.warm_cache_hit_pct)}
              </span>
              <span className='font-semibold tabular-nums'>{req1h}</span>
            </div>
            <div className='mt-2.5 flex items-baseline justify-between'>
              <span className='font-mono text-sm font-semibold tabular-nums'>
                {(sla?.input_tokens ?? 0).toLocaleString()} / {(sla?.output_tokens ?? 0).toLocaleString()}
              </span>
              <span className='text-[11px] text-muted-foreground'>入/出 Tokens</span>
            </div>
            <p className='mt-2 text-[11px] text-muted-foreground tabular-nums'>
              读缓存 {(sla?.cache_read_tokens ?? 0).toLocaleString()} · 写 {(sla?.cache_create_tokens ?? 0).toLocaleString()}
            </p>
          </div>
        </div>
      </div>

      {/* Near-1h SLA Grid */}
      <div className='surface-card p-6'>
        <div className='mb-4 flex items-center justify-between gap-2'>
          <div className='flex items-center gap-2'>
            <Gauge className='h-4 w-4 text-primary' />
            <h3 className='text-[15px] font-semibold tracking-tight'>服务质量</h3>
            <span className='rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground'>
              近 1 小时
            </span>
          </div>
          <span className='text-xs text-muted-foreground tabular-nums'>
            粘性 {live?.sticky_total ?? 0} 条 · 风控拦截 {live?.risk_blocked_total ?? 0} 次
          </span>
        </div>

        <div className='grid gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5'>
          <SlaTile
            label='成功率'
            value={`${(sla?.success_rate_pct ?? 100).toFixed(1)}%`}
            sub={`${ok1h} / ${req1h} · 错 ${err1h}`}
            tone={(sla?.success_rate_pct ?? 100) >= 95 ? 'ok' : (sla?.success_rate_pct ?? 100) >= 80 ? 'warn' : 'bad'}
          />
          <SlaTile
            label='错误率'
            value={`${(sla?.error_rate_pct ?? 0).toFixed(1)}%`}
            sub={`429 ${sla?.err_429 ?? 0} · 503 ${sla?.err_503 ?? 0} · 529 ${sla?.err_529 ?? 0}`}
            tone={(sla?.error_rate_pct ?? 0) === 0 ? 'neutral' : 'bad'}
          />
          <SlaTile
            label='首字 p50'
            value={fmtMs(sla?.ttft_p50_ms)}
            sub={`avg ${fmtMs(sla?.ttft_avg_ms)} · ${sla?.ttft_samples ?? 0} 样本`}
          />
          <SlaTile
            label='首字 p95'
            value={fmtMs(sla?.ttft_p95_ms)}
            sub={`p99 ${fmtMs(sla?.ttft_p99_ms)} · 最大 ${fmtMs(sla?.ttft_max_ms)}`}
          />
          <SlaTile
            label='耗时 p50'
            value={fmtMs(sla?.dur_p50_ms)}
            sub={`p95 ${fmtMs(sla?.dur_p95_ms)} · avg ${fmtMs(sla?.dur_avg_ms)}`}
          />
          <SlaTile
            label='QPS'
            value={(sla?.qps_avg ?? 0).toFixed(3)}
            sub={`当前 ${(sla?.qps_current ?? 0).toFixed(3)} · 峰值 ${(sla?.qps_peak ?? 0).toFixed(3)}`}
          />
          <SlaTile
            label='TPS'
            value={(sla?.tps_total ?? 0).toFixed(1)}
            sub={`入 ${(sla?.input_tokens ?? 0).toLocaleString()} / 出 ${(sla?.output_tokens ?? 0).toLocaleString()}`}
          />
          <SlaTile
            label='流式占比'
            value={fmtPct(sla?.stream_ratio_pct)}
            sub={`流式 ${sla?.stream_count ?? 0}`}
          />
          <SlaTile
            label='缓存命中（非首轮）'
            value={fmtPct(sla?.warm_cache_hit_pct ?? sla?.cache_hit_pct)}
            sub={`含冷启 ${fmtPct(sla?.cache_hit_pct)} · 读 ${(sla?.cache_read_tokens ?? 0).toLocaleString()} · 写 ${(sla?.cache_create_tokens ?? 0).toLocaleString()}`}
            tone={(sla?.warm_cache_hit_pct ?? 100) >= 85 ? 'ok' : 'warn'}
          />
          <SlaTile
            label='粘性调度'
            value={fmtPct(sla?.sticky_ratio_pct)}
            sub={`sticky ${sla?.sticky_hits ?? 0} / ${req1h} 次选号`}
          />
        </div>
      </div>

      {/* Model Families + Error Groups */}
      <div className='grid gap-5 lg:grid-cols-2'>
        <div className='surface-card overflow-hidden'>
          <div className='flex items-center justify-between border-b border-border/50 px-6 py-4'>
            <div className='flex items-center gap-2'>
              <h3 className='text-[15px] font-semibold tracking-tight'>模型家族</h3>
              <span className='rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground'>
                近 1 小时
              </span>
            </div>
            <Button
              variant='ghost'
              size='sm'
              className='h-7 gap-1 rounded-lg text-xs text-primary hover:bg-primary/10 hover:text-primary'
              onClick={() => onNavigate('models')}
            >
              模型广场
              <ArrowRight className='h-3 w-3' />
            </Button>
          </div>
          <Table>
            <TableHeader>
              <TableRow className='border-border/50 hover:bg-transparent'>
                <TableHead className='h-10 px-6 text-xs text-muted-foreground'>模型家族</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs text-muted-foreground'>请求</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs text-muted-foreground'>错误</TableHead>
                <TableHead className='h-10 px-4 text-right text-xs text-muted-foreground'>首字 avg</TableHead>
                <TableHead className='h-10 px-6 text-right text-xs text-muted-foreground'>耗时 avg</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(sla?.families || ['Opus', 'Sonnet', 'Haiku', 'Fable'].map((family) => ({
                family,
                requests: 0,
                errors: 0,
                ttft_avg_ms: 0,
                dur_avg_ms: 0,
              }))).map((f) => (
                <TableRow key={f.family} className='border-border/40 hover:bg-muted/35'>
                  <TableCell className='px-6 py-3 text-sm font-medium'>{f.family}</TableCell>
                  <TableCell className='px-4 py-3 text-right text-sm tabular-nums'>{f.requests}</TableCell>
                  <TableCell className={`px-4 py-3 text-right text-sm tabular-nums ${f.errors > 0 ? 'font-semibold text-[#f31260]' : 'text-muted-foreground'}`}>
                    {f.errors}
                  </TableCell>
                  <TableCell className='px-4 py-3 text-right text-xs tabular-nums text-muted-foreground'>
                    {fmtMs(f.ttft_avg_ms)}
                  </TableCell>
                  <TableCell className='px-6 py-3 text-right text-xs tabular-nums text-muted-foreground'>
                    {fmtMs(f.dur_avg_ms)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className='surface-card flex flex-col overflow-hidden'>
          <div className='flex items-center justify-between border-b border-border/50 px-6 py-4'>
            <div className='flex items-center gap-2'>
              <AlertTriangle className={`h-4 w-4 ${(sla?.error_groups?.length ?? 0) > 0 ? 'text-[#f31260]' : 'text-muted-foreground'}`} />
              <h3 className='text-[15px] font-semibold tracking-tight'>错误集合</h3>
              <span className='rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground'>
                近 1 小时
              </span>
            </div>
            <Button
              variant='ghost'
              size='sm'
              className='h-7 gap-1 rounded-lg text-xs text-primary hover:bg-primary/10 hover:text-primary'
              onClick={() => onOpenLogs('error')}
            >
              查看错误日志
              <ArrowRight className='h-3 w-3' />
            </Button>
          </div>
          <div className='flex-1 p-5'>
            {!sla?.error_groups || sla.error_groups.length === 0 ? (
              <div className='flex h-full min-h-[168px] items-center justify-center rounded-2xl bg-muted/35 text-sm text-muted-foreground'>
                该窗口无错误
              </div>
            ) : (
              <div className='space-y-2.5'>
                {sla.error_groups.map((eg) => (
                  <button
                    key={`${eg.http_status}-${eg.error_code}`}
                    type='button'
                    onClick={() => onOpenLogs('error')}
                    className='flex w-full items-start justify-between gap-3 rounded-2xl bg-muted/40 px-4 py-3 text-left transition-colors hover:bg-muted/70'
                  >
                    <div className='min-w-0 flex-1'>
                      <div className='flex items-center gap-2'>
                        <span className='pill-soft-bad rounded-full px-2 py-0.5 font-mono text-[10.5px] font-semibold'>
                          {eg.http_status}
                        </span>
                        <span className='truncate font-mono text-xs font-medium'>{eg.error_code}</span>
                      </div>
                      {eg.error_message ? (
                        <p className='mt-1 truncate text-[11.5px] text-muted-foreground'>{eg.error_message}</p>
                      ) : null}
                    </div>
                    <div className='shrink-0 text-right'>
                      <div className='text-sm font-semibold tabular-nums text-[#f31260]'>{eg.count} 次</div>
                      <div className='text-[10.5px] text-muted-foreground tabular-nums'>{formatTime(eg.last_ts_ms)}</div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Live Throughput + Join Command */}
      <div className='grid gap-5 lg:grid-cols-3'>
        <div className='surface-card p-6 lg:col-span-2'>
          <div className='mb-5 flex items-center justify-between gap-3'>
            <div>
              <h3 className='text-[15px] font-semibold tracking-tight'>实时吞吐趋势</h3>
              <p className='mt-0.5 text-xs text-muted-foreground'>最近 6 分钟的请求与异常变化</p>
            </div>
            <span className='pill-soft-primary rounded-full px-3 py-1 text-[11.5px] font-medium'>
              {live?.pool_policy?.intra_tier_strategy || 'balanced'}
            </span>
          </div>
          <div className='h-[220px]'>
            {chartData.length === 0 ? (
              <div className='flex h-full items-center justify-center rounded-2xl bg-muted/40 text-sm text-muted-foreground'>
                暂无实时流量，发送一条测试消息即可生成趋势曲线
              </div>
            ) : (
              <ResponsiveContainer width='100%' height='100%'>
                <AreaChart data={chartData} margin={{ top: 6, right: 6, left: -16, bottom: 0 }}>
                  <defs>
                    <linearGradient id='reqGrad' x1='0' y1='0' x2='0' y2='1'>
                      <stop offset='0%' stopColor='#006fee' stopOpacity={0.22} />
                      <stop offset='100%' stopColor='#006fee' stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id='errGrad' x1='0' y1='0' x2='0' y2='1'>
                      <stop offset='0%' stopColor='#f31260' stopOpacity={0.2} />
                      <stop offset='100%' stopColor='#f31260' stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray='4 4' vertical={false} stroke='rgba(113,113,122,0.14)' />
                  <XAxis dataKey='time' axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#71717a' }} />
                  <YAxis allowDecimals={false} axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#71717a' }} />
                  <RechartsTooltip
                    contentStyle={{
                      background: 'var(--popover)',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      boxShadow: '0 8px 24px -8px rgba(0,0,0,0.15)',
                      fontSize: '12px',
                    }}
                  />
                  <Area type='monotone' dataKey='requests' name='请求' stroke='#006fee' fill='url(#reqGrad)' strokeWidth={2} />
                  <Area type='monotone' dataKey='errors' name='错误' stroke='#f31260' fill='url(#errGrad)' strokeWidth={2} />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className='surface-card flex flex-col justify-between p-6'>
          <div>
            <h3 className='text-[15px] font-semibold tracking-tight'>接入新节点</h3>
            <p className='mt-1 text-xs text-muted-foreground'>
              在 Mac mini 上运行即可反向连入集群，无需公网 IP 或端口映射
            </p>
            <div className='mt-4 rounded-2xl bg-muted/60 p-3.5 font-mono text-[11px] leading-relaxed break-all text-foreground/80'>
              {joinCmd}
            </div>
            <Button
              size='sm'
              variant='secondary'
              className='mt-3 h-9 w-full gap-1.5 rounded-xl text-xs font-medium'
              onClick={copyJoin}
            >
              <Copy className='h-3.5 w-3.5' />
              复制接入命令
            </Button>
          </div>
          <div className='mt-5 space-y-2 border-t border-border/50 pt-4 text-xs'>
            <div className='flex items-center justify-between'>
              <span className='text-muted-foreground'>转发协议</span>
              <span className='font-mono text-[11px]'>/v1/messages · /v1/chat/completions</span>
            </div>
            <div className='flex items-center justify-between'>
              <span className='text-muted-foreground'>数据库后端</span>
              <span className='font-mono text-[11px]'>{(ov?.db_backend ?? live?.db_backend) === 'postgres' ? 'PostgreSQL' : 'JSON'}</span>
            </div>
            <div className='flex items-center justify-between'>
              <span className='text-muted-foreground'>默认号池</span>
              <span className='font-medium'>{ov?.default_pool_id || live?.default_pool_id || 'default'}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Node Cards */}
      <div className='surface-card p-6'>
        <div className='mb-5 flex items-center justify-between gap-3'>
          <div className='flex items-center gap-2'>
            <Server className='h-4 w-4 text-primary' />
            <div>
              <h3 className='text-[15px] font-semibold tracking-tight'>物理节点与被动限额窗口</h3>
              <p className='mt-0.5 text-xs text-muted-foreground'>
                仅通过官方 SDK 流内 rate_limit_event 被动采集 5h / 7d 利用率，或按需手动触发 /usage 查询
              </p>
            </div>
          </div>
          <Button
            size='sm'
            variant='ghost'
            className='h-8 gap-1 rounded-xl text-xs font-medium text-primary hover:bg-primary/10 hover:text-primary'
            onClick={() => onNavigate('nodes')}
          >
            全部节点
            <ArrowRight className='h-3.5 w-3.5' />
          </Button>
        </div>

        {schedNodes.length === 0 ? (
          <div className='rounded-2xl bg-muted/40 py-10 text-center text-sm text-muted-foreground'>
            还没有 Mac mini 节点在线，复制上方命令到节点执行后即可自动上线
          </div>
        ) : (
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            {schedNodes.map((n) => {
              const conn = connMap.get(n.node_key)
              const online = Boolean(conn)
              const maxConc = conn?.max_concurrency ?? n.max_concurrency ?? 2
              const q5 = n.quota_util_5h_pct ?? 0
              const q7 = n.quota_util_7d_pct ?? 0
              const pillClass = !online
                ? 'pill-soft-bad'
                : n.schedulable
                  ? 'pill-soft-ok'
                  : 'pill-soft-warn'
              return (
                <div
                  key={n.node_key}
                  className='rounded-2xl bg-muted/40 p-4 transition-colors hover:bg-muted/65'
                >
                  <div className='flex items-start justify-between gap-2'>
                    <div className='min-w-0'>
                      <div className='flex items-center gap-2'>
                        <span className='truncate text-sm font-semibold'>{n.node_id}</span>
                        {conn?.pool_id ? (
                          <span className='rounded-md bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground'>
                            {conn.pool_id}
                          </span>
                        ) : null}
                      </div>
                      <div className='mt-0.5 truncate font-mono text-[11px] text-muted-foreground'>
                        {n.node_key}
                      </div>
                    </div>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${pillClass}`}>
                      {!online ? '离线' : conn?.manual_paused ? '手动暂停' : n.schedulable ? '在线' : n.unschedulable_reason || '暂停'}
                    </span>
                  </div>
                  <div className='mt-4 space-y-2.5 text-xs'>
                    <div className='space-y-1'>
                      <div className='flex justify-between'>
                        <span className='text-muted-foreground'>并发槽位</span>
                        <span className='font-medium tabular-nums'>
                          {n.in_flight} / {maxConc}
                        </span>
                      </div>
                      <Progress
                        value={Math.min(100, (n.in_flight / Math.max(1, maxConc)) * 100)}
                        className='h-1.5 bg-background/80'
                      />
                    </div>
                    <div className='space-y-1'>
                      <div className='flex justify-between gap-2'>
                        <span className='text-muted-foreground'>5h 窗口</span>
                        <span className='font-medium tabular-nums'>
                          {`${q5.toFixed(1)}%`}
                          {n.quota_reset_5h_at_ms ? (
                            <span className='ml-1.5 font-normal text-muted-foreground'>
                              ({formatRelative(n.quota_reset_5h_at_ms)})
                            </span>
                          ) : null}
                        </span>
                      </div>
                      <Progress value={Math.min(100, q5)} className='h-1.5 bg-background/80' />
                    </div>
                    <div className='space-y-1'>
                      <div className='flex justify-between gap-2'>
                        <span className='text-muted-foreground'>7d 窗口</span>
                        <span className='font-medium tabular-nums'>
                          {`${q7.toFixed(1)}%`}
                          {n.quota_reset_7d_at_ms ? (
                            <span className='ml-1.5 font-normal text-muted-foreground'>
                              ({formatRelative(n.quota_reset_7d_at_ms)})
                            </span>
                          ) : null}
                        </span>
                      </div>
                      <Progress value={Math.min(100, q7)} className='h-1.5 bg-background/80' />
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

function SlaTile({
  label,
  value,
  sub,
  tone = 'neutral',
}: {
  label: string
  value: string
  sub: string
  tone?: 'neutral' | 'ok' | 'warn' | 'bad'
}) {
  const valueCls =
    tone === 'ok'
      ? 'text-[#12a150] dark:text-[#45d483]'
      : tone === 'warn'
        ? 'text-[#c4841d] dark:text-[#f7b750]'
        : tone === 'bad'
          ? 'text-[#d10a51] dark:text-[#f54180]'
          : 'text-foreground'
  return (
    <div className='rounded-2xl bg-muted/40 px-4 py-3.5 transition-colors hover:bg-muted/65'>
      <div className='text-[11.5px] font-medium text-muted-foreground'>{label}</div>
      <div className={`mt-1 text-[20px] leading-tight font-semibold tracking-tight tabular-nums ${valueCls}`}>
        {value}
      </div>
      <div className='mt-1 truncate text-[10.5px] text-muted-foreground tabular-nums'>{sub}</div>
    </div>
  )
}
