import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Activity,
  BarChart3,
  Boxes,
  Database,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  LogOut,
  MessageSquareCode,
  Moon,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Sun,
} from 'lucide-react'
import { Toaster, toast } from 'sonner'
import { CommandPalette, type PageId } from '@/components/command-palette'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { TooltipProvider } from '@/components/ui/tooltip'
import { apiFetch, getToken, setToken, type LiveResponse } from '@/lib/api'
import { KeysPage } from '@/pages/keys'
import { LogsPage } from '@/pages/logs'
import { ModelsPage } from '@/pages/models'
import { NodesPage } from '@/pages/nodes'
import { OverviewPage } from '@/pages/overview'
import { PlaygroundPage } from '@/pages/playground'
import { PoolsPage } from '@/pages/pools'
import { RiskPage } from '@/pages/risk'
import { SettingsPage } from '@/pages/settings'
import { StickyPage } from '@/pages/sticky'
import { UsagePage } from '@/pages/usage'

const NAV_GROUPS: {
  title: string
  items: { id: PageId; label: string; icon: React.ReactNode }[]
}[] = [
  {
    title: '监控与统计',
    items: [
      { id: 'overview', label: '集群总览', icon: <LayoutDashboard className='h-[17px] w-[17px]' /> },
      { id: 'usage', label: '计费与统计', icon: <BarChart3 className='h-[17px] w-[17px]' /> },
      { id: 'logs', label: '请求日志', icon: <ScrollText className='h-[17px] w-[17px]' /> },
    ],
  },
  {
    title: '集群与模型',
    items: [
      { id: 'nodes', label: '物理节点', icon: <Server className='h-[17px] w-[17px]' /> },
      { id: 'models', label: '模型广场', icon: <Boxes className='h-[17px] w-[17px]' /> },
      { id: 'pools', label: '号池与策略', icon: <GitBranch className='h-[17px] w-[17px]' /> },
      { id: 'sticky', label: '会话粘性', icon: <Activity className='h-[17px] w-[17px]' /> },
    ],
  },
  {
    title: '安全与系统',
    items: [
      { id: 'keys', label: 'API Key', icon: <KeyRound className='h-[17px] w-[17px]' /> },
      { id: 'risk', label: '内容风控', icon: <ShieldAlert className='h-[17px] w-[17px]' /> },
      { id: 'playground', label: '对话测试', icon: <MessageSquareCode className='h-[17px] w-[17px]' /> },
      { id: 'settings', label: '系统设置', icon: <Settings className='h-[17px] w-[17px]' /> },
    ],
  },
]

const ALL_NAV = NAV_GROUPS.flatMap((g) => g.items)

export function App() {
  const [page, setPage] = useState<PageId>('overview')
  const [logsInitialKind, setLogsInitialKind] = useState<string>('all')
  const [logsNavSeq, setLogsNavSeq] = useState(0)
  const [selectedModelForPlay, setSelectedModelForPlay] = useState<string | null>(null)

  const navigate = useCallback((p: PageId) => {
    if (p === 'logs') {
      setLogsInitialKind('all')
      setLogsNavSeq((n) => n + 1)
    }
    setPage(p)
  }, [])

  const openLogsWithKind = useCallback((kind: string) => {
    setLogsInitialKind(kind)
    setLogsNavSeq((n) => n + 1)
    setPage('logs')
  }, [])
  const [authed, setAuthed] = useState(Boolean(getToken()))
  const [tokenInput, setTokenInput] = useState(getToken())
  const [live, setLive] = useState<LiveResponse | null>(null)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  const themeBtnRef = useRef<HTMLButtonElement | null>(null)

  // Radial View Transitions reveal expanding from the top-right toggle button.
  const toggleTheme = useCallback(
    (e?: React.MouseEvent<HTMLElement>) => {
      const next = !dark
      const apply = () => {
        setDark(next)
        document.documentElement.classList.toggle('dark', next)
      }

      const startVT = (document as unknown as {
        startViewTransition?: (cb: () => void) => { ready: Promise<void> }
      }).startViewTransition

      const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      if (!startVT || prefersReduced) {
        apply()
        return
      }

      const rect = e?.currentTarget?.getBoundingClientRect() ?? themeBtnRef.current?.getBoundingClientRect()
      const x = rect ? rect.left + rect.width / 2 : window.innerWidth - 32
      const y = rect ? rect.top + rect.height / 2 : 32
      const endRadius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y),
      )

      const vt = startVT.call(document, apply)
      vt.ready.then(() => {
        document.documentElement.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${endRadius}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration: 520,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            pseudoElement: '::view-transition-new(root)',
          },
        )
      })
    },
    [dark],
  )

  const refresh = useCallback(async (silent = false) => {
    if (!getToken()) return
    if (!silent) setRefreshing(true)
    try {
      const data = await apiFetch<LiveResponse>('/api/live')
      setLive(data)
      setAuthed(true)
    } catch (err) {
      const status = (err as { status?: number }).status
      if (status === 401) {
        setAuthed(false)
        setLive(null)
        if (!silent) toast.error('INTERNAL_TOKEN 验证失败')
      } else if (!silent) {
        toast.error(`刷新失败：${(err as Error).message}`)
      }
    } finally {
      if (!silent) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    if (!authed) return
    void refresh(true)
    const id = setInterval(() => void refresh(true), 4000)
    return () => clearInterval(id)
  }, [authed, refresh])

  const submitLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!tokenInput.trim()) {
      toast.error('请输入 INTERNAL_TOKEN')
      return
    }
    setToken(tokenInput.trim())
    try {
      const data = await apiFetch<LiveResponse>('/api/live')
      setLive(data)
      setAuthed(true)
      toast.success('已连接 Mac mini 调度平台')
    } catch (err) {
      setToken('')
      toast.error(`连接失败：${(err as Error).message}`)
    }
  }

  const logout = () => {
    setToken('')
    setTokenInput('')
    setAuthed(false)
    setLive(null)
    toast.info('已退出登录')
  }

  const onlineCount = live?.connected_nodes?.length ?? 0
  const activeBanCount = live?.risk_active_bans ?? 0

  return (
    <TooltipProvider delayDuration={150}>
      <Toaster richColors position='top-right' theme={dark ? 'dark' : 'light'} />
      {!authed ? (
        <div className='relative flex min-h-screen items-center justify-center overflow-hidden p-6'>
          <div className='pointer-events-none absolute -top-32 left-1/2 h-[420px] w-[720px] -translate-x-1/2 rounded-full bg-primary/10 blur-3xl' />
          <div className='surface-card relative w-full max-w-[420px] p-8'>
            <div className='mb-7 flex flex-col items-center text-center'>
              <div className='mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-lg shadow-primary/25'>
                <Server className='h-5 w-5' />
              </div>
              <h1 className='text-xl font-semibold tracking-tight'>Mac mini 集群控制台</h1>
              <p className='mt-1.5 text-sm text-muted-foreground'>
                输入服务端 <code className='rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs'>INTERNAL_TOKEN</code> 连接调度平台
              </p>
            </div>
            <form onSubmit={submitLogin} className='space-y-4'>
              <div className='relative'>
                <KeyRound className='absolute top-3 left-3.5 h-4 w-4 text-muted-foreground' />
                <Input
                  type='password'
                  placeholder='it_...'
                  className='h-11 rounded-xl border-transparent bg-muted/70 pl-10 font-mono text-sm shadow-none focus-visible:border-primary/40 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/15'
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  autoFocus
                />
              </div>
              <Button
                type='submit'
                className='h-11 w-full rounded-xl bg-primary text-sm font-medium text-primary-foreground shadow-md shadow-primary/20 hover:bg-primary/90'
              >
                进入控制台
              </Button>
            </form>
            <div className='mt-6 flex items-center justify-between border-t border-border/50 pt-4 text-xs text-muted-foreground'>
              <span>物理节点中转调度</span>
              <button
                ref={themeBtnRef}
                type='button'
                onClick={toggleTheme}
                className='inline-flex items-center gap-1.5 rounded-lg px-2 py-1 hover:bg-muted hover:text-foreground'
              >
                {dark ? <Sun className='h-3.5 w-3.5' /> : <Moon className='h-3.5 w-3.5' />}
                {dark ? '浅色' : '深色'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className='flex min-h-screen md:p-2.5 md:gap-2.5'>
          {/* Left Sidebar (blends into outer shell, contrasts with rounded inset right panel) */}
          <aside className='sticky top-2.5 hidden h-[calc(100vh-1.25rem)] w-[236px] shrink-0 flex-col md:flex'>
            <div className='flex h-14 items-center gap-3 px-3'>
              <div className='flex h-9 w-9 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm shadow-primary/25'>
                <Server className='h-[18px] w-[18px]' />
              </div>
              <div className='min-w-0 leading-tight'>
                <div className='truncate text-[14px] font-semibold tracking-tight'>Mac mini 集群</div>
                <div className='text-[11px] text-muted-foreground'>物理节点调度台</div>
              </div>
            </div>

            <nav className='flex-1 space-y-5 overflow-y-auto px-2 py-3'>
              {NAV_GROUPS.map((group) => (
                <div key={group.title} className='space-y-0.5'>
                  <div className='px-3 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground/80'>
                    {group.title}
                  </div>
                  {group.items.map((item) => {
                    const active = page === item.id
                    return (
                      <button
                        key={item.id}
                        type='button'
                        onClick={() => navigate(item.id)}
                        className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-[13.5px] ${
                          active
                            ? 'bg-card font-semibold text-primary shadow-sm ring-1 ring-border/50'
                            : 'font-medium text-muted-foreground hover:bg-card/60 hover:text-foreground'
                        }`}
                      >
                        <span className={active ? 'text-primary' : 'opacity-80'}>{item.icon}</span>
                        <span>{item.label}</span>
                        {item.id === 'nodes' ? (
                          <span
                            className={`ml-auto rounded-full px-2 py-0.5 text-[10.5px] font-semibold tabular-nums ${
                              active ? 'pill-soft-primary' : 'bg-card/80 text-muted-foreground'
                            }`}
                          >
                            {onlineCount}
                          </span>
                        ) : null}
                        {item.id === 'risk' && activeBanCount > 0 ? (
                          <span className='pill-soft-bad ml-auto rounded-full px-2 py-0.5 text-[10.5px] font-semibold tabular-nums'>
                            {activeBanCount}
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              ))}
            </nav>

            <div className='space-y-2 px-2 pb-1'>
              <div className='flex items-center justify-between rounded-xl bg-card/70 px-3 py-2 text-[11.5px] ring-1 ring-border/40'>
                <span className='flex items-center gap-2 text-muted-foreground'>
                  <span className={`h-2 w-2 rounded-full ${onlineCount > 0 ? 'bg-[#17c964]' : 'bg-[#f5a524]'}`} />
                  {onlineCount > 0 ? `${onlineCount} 台在线` : '等待接入'}
                </span>
                <span className='inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground'>
                  <Database className='h-3 w-3' />
                  {live?.db_backend === 'postgres' ? 'PG' : 'JSON'}
                </span>
              </div>
              <Button
                variant='ghost'
                size='sm'
                className='h-8 w-full justify-start gap-2 rounded-xl text-xs font-medium text-muted-foreground hover:bg-card/60 hover:text-foreground'
                onClick={logout}
              >
                <LogOut className='h-3.5 w-3.5' />
                退出登录
              </Button>
            </div>
          </aside>

          {/* Rounded Inset Right Main Panel (contrasts crisply with outer shell) */}
          <div className='inset-panel flex min-h-screen min-w-0 flex-1 flex-col overflow-hidden md:min-h-[calc(100vh-1.25rem)]'>
            <header className='sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-border/50 bg-background/80 px-5 backdrop-blur-xl md:px-7'>
              <div className='flex items-center gap-3'>
                <h1 className='text-[15.5px] font-semibold tracking-tight'>
                  {ALL_NAV.find((i) => i.id === page)?.label}
                </h1>
                <span
                  className={`hidden items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium sm:inline-flex ${
                    onlineCount > 0 ? 'pill-soft-ok' : 'pill-soft-warn'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${onlineCount > 0 ? 'bg-[#17c964]' : 'bg-[#f5a524]'}`} />
                  {onlineCount} 在线节点
                </span>
              </div>

              <div className='flex items-center gap-2'>
                <button
                  type='button'
                  onClick={() => setCmdOpen(true)}
                  className='hidden h-8.5 items-center gap-2 rounded-xl bg-card px-3 text-xs text-muted-foreground shadow-sm ring-1 ring-border/60 hover:text-foreground sm:inline-flex'
                >
                  <Search className='h-3.5 w-3.5' />
                  <span>搜索页面...</span>
                  <kbd className='ml-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px]'>⌘K</kbd>
                </button>
                <Button
                  variant='ghost'
                  size='icon'
                  className='h-8.5 w-8.5 rounded-xl bg-card shadow-sm ring-1 ring-border/60 hover:bg-muted'
                  onClick={() => void refresh(false)}
                  title='立即刷新'
                >
                  <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
                </Button>
                <Button
                  ref={themeBtnRef}
                  variant='ghost'
                  size='icon'
                  className='h-8.5 w-8.5 rounded-xl bg-card shadow-sm ring-1 ring-border/60 hover:bg-muted'
                  onClick={toggleTheme}
                  title='切换浅色 / 深色（圆形扩散）'
                >
                  {dark ? <Sun className='h-4 w-4' /> : <Moon className='h-4 w-4' />}
                </Button>
              </div>
            </header>

            <div className='flex gap-1.5 overflow-x-auto border-b border-border/50 bg-card/60 px-4 py-2 backdrop-blur md:hidden'>
              {ALL_NAV.map((item) => {
                const active = page === item.id
                return (
                  <button
                    key={item.id}
                    type='button'
                    onClick={() => navigate(item.id)}
                    className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
                      active ? 'pill-soft-primary' : 'text-muted-foreground hover:bg-muted'
                    }`}
                  >
                    {item.icon}
                    {item.label}
                  </button>
                )
              })}
            </div>

            <main className='mx-auto w-full max-w-[1240px] flex-1 p-5 md:p-7'>
              {page === 'overview' ? (
                <OverviewPage
                  live={live}
                  onNavigate={navigate}
                  onOpenLogs={openLogsWithKind}
                />
              ) : null}
              {page === 'usage' ? <UsagePage /> : null}
              {page === 'models' ? (
                <ModelsPage
                  onTestModel={(id) => {
                    setSelectedModelForPlay(id)
                    setPage('playground')
                  }}
                />
              ) : null}
              {page === 'nodes' ? <NodesPage live={live} onRefresh={() => void refresh(true)} /> : null}
              {page === 'pools' ? <PoolsPage live={live} onRefresh={() => void refresh(true)} /> : null}
              {page === 'sticky' ? <StickyPage /> : null}
              {page === 'keys' ? <KeysPage /> : null}
              {page === 'risk' ? <RiskPage /> : null}
              {page === 'logs' ? (
                <LogsPage
                  key={logsNavSeq}
                  live={live}
                  initialKind={logsInitialKind}
                />
              ) : null}
              {page === 'playground' ? (
                <PlaygroundPage
                  initialModel={selectedModelForPlay}
                  onAfterTurn={() => void refresh(true)}
                />
              ) : null}
              {page === 'settings' ? <SettingsPage /> : null}
            </main>
          </div>
        </div>
      )}

      <CommandPalette
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        onNavigate={navigate}
        onRefresh={() => void refresh(false)}
        onToggleTheme={() => toggleTheme()}
      />
    </TooltipProvider>
  )
}

export default App
