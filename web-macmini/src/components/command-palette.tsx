import { useEffect } from 'react'
import {
  Activity,
  BarChart3,
  Boxes,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  MessageSquareCode,
  Moon,
  RefreshCw,
  ScrollText,
  Server,
  Settings,
  ShieldAlert,
  Sun,
} from 'lucide-react'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command'

export type PageId =
  | 'overview'
  | 'usage'
  | 'logs'
  | 'nodes'
  | 'models'
  | 'pools'
  | 'sticky'
  | 'keys'
  | 'risk'
  | 'playground'
  | 'settings'

export function CommandPalette({
  open,
  onOpenChange,
  onNavigate,
  onRefresh,
  onToggleTheme,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onNavigate: (page: PageId) => void
  onRefresh: () => void
  onToggleTheme: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        onOpenChange(!open)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onOpenChange])

  const run = (fn: () => void) => {
    onOpenChange(false)
    fn()
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title='快捷导航'
      description='输入页面名或操作快速跳转'
    >
      <CommandInput placeholder='搜索页面或操作...' />
      <CommandList>
        <CommandEmpty>没有找到匹配项</CommandEmpty>
        <CommandGroup heading='监控与日志'>
          <CommandItem onSelect={() => run(() => onNavigate('overview'))}>
            <LayoutDashboard className='mr-2 h-4 w-4' />
            集群总览
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('usage'))}>
            <BarChart3 className='mr-2 h-4 w-4' />
            计费与统计
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('logs'))}>
            <ScrollText className='mr-2 h-4 w-4' />
            请求日志
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading='集群与模型'>
          <CommandItem onSelect={() => run(() => onNavigate('nodes'))}>
            <Server className='mr-2 h-4 w-4' />
            物理节点
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('models'))}>
            <Boxes className='mr-2 h-4 w-4' />
            模型广场
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('pools'))}>
            <GitBranch className='mr-2 h-4 w-4' />
            号池与策略
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('sticky'))}>
            <Activity className='mr-2 h-4 w-4' />
            会话粘性
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading='安全与设置'>
          <CommandItem onSelect={() => run(() => onNavigate('keys'))}>
            <KeyRound className='mr-2 h-4 w-4' />
            API Key 管理
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('risk'))}>
            <ShieldAlert className='mr-2 h-4 w-4' />
            内容风控 (JEV)
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('playground'))}>
            <MessageSquareCode className='mr-2 h-4 w-4' />
            对话测试
          </CommandItem>
          <CommandItem onSelect={() => run(() => onNavigate('settings'))}>
            <Settings className='mr-2 h-4 w-4' />
            系统设置
          </CommandItem>
        </CommandGroup>
        <CommandSeparator />
        <CommandGroup heading='操作'>
          <CommandItem onSelect={() => run(onRefresh)}>
            <RefreshCw className='mr-2 h-4 w-4' />
            立即刷新状态
          </CommandItem>
          <CommandItem onSelect={() => run(onToggleTheme)}>
            <Sun className='mr-2 h-4 w-4 dark:hidden' />
            <Moon className='mr-2 hidden h-4 w-4 dark:block' />
            切换浅色 / 深色
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  )
}
