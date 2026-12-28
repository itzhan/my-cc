import { useCallback, useEffect, useState } from 'react'
import { Copy, KeyRound, Plus, Trash2 } from 'lucide-react'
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { apiFetch, formatTime, type TenantKeyView } from '@/lib/api'

export function KeysPage() {
  const [keys, setKeys] = useState<TenantKeyView[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  const [maxRpm, setMaxRpm] = useState('60')
  const [maxConc, setMaxConc] = useState('4')
  const [poolId, setPoolId] = useState('default')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<{ ok: boolean; keys: TenantKeyView[] }>('/api/keys')
      setKeys(res.keys || [])
    } catch (err) {
      toast.error(`加载密钥失败：${(err as Error).message}`)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const createKey = async () => {
    if (!label.trim()) {
      toast.error('请填写客户名称或备注')
      return
    }
    setBusy(true)
    try {
      const res = await apiFetch<{ ok: boolean; key: TenantKeyView; secret: string }>('/api/keys', {
        method: 'POST',
        body: JSON.stringify({
          label: label.trim(),
          pool_id: poolId.trim() || 'default',
          max_rpm: Number(maxRpm) || 60,
          max_concurrency: Number(maxConc) || 4,
        }),
      })
      setIssuedSecret(res.secret)
      setLabel('')
      setCreateOpen(false)
      toast.success('已签发新密钥，明文仅展示一次')
      await load()
    } catch (err) {
      toast.error(`创建失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  const toggleEnabled = async (k: TenantKeyView, enabled: boolean) => {
    try {
      await apiFetch(`/api/keys/${encodeURIComponent(k.id)}`, {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      })
      toast.success(enabled ? `已启用 ${k.label}` : `已停用 ${k.label}`)
      await load()
    } catch (err) {
      toast.error(`更新失败：${(err as Error).message}`)
    }
  }

  const removeKey = async (k: TenantKeyView) => {
    try {
      await apiFetch(`/api/keys/${encodeURIComponent(k.id)}`, { method: 'DELETE' })
      toast.success(`已删除 ${k.label}`)
      await load()
    } catch (err) {
      toast.error(`删除失败：${(err as Error).message}`)
    }
  }

  const copySecret = async (text: string) => {
    await navigator.clipboard.writeText(text)
    toast.success('已复制到剪贴板')
  }

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-semibold tracking-tight'>API Key 管理</h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            按客户签发独立密钥，分别配置 RPM 与并发上限，触发风控时按单个 Key 隔离
          </p>
        </div>
        <Button
          size='sm'
          className='h-9 gap-1.5 rounded-xl bg-primary px-4 text-xs font-medium text-primary-foreground shadow-sm shadow-primary/20 hover:bg-primary/90'
          onClick={() => setCreateOpen(true)}
        >
          <Plus className='h-4 w-4' />
          新建密钥
        </Button>
      </div>

      <div className='surface-card overflow-hidden'>
        <div className='overflow-x-auto'>
          <Table>
            <TableHeader>
              <TableRow className='border-border/50 hover:bg-transparent'>
                <TableHead className='h-11 px-5 text-xs font-medium text-muted-foreground'>名称</TableHead>
                <TableHead className='h-11 px-5 text-xs font-medium text-muted-foreground'>密钥摘要</TableHead>
                <TableHead className='h-11 px-5 text-xs font-medium text-muted-foreground'>号池</TableHead>
                <TableHead className='h-11 px-5 text-xs font-medium text-muted-foreground'>RPM / 并发</TableHead>
                <TableHead className='h-11 px-5 text-xs font-medium text-muted-foreground'>请求 / 拦截</TableHead>
                <TableHead className='h-11 px-5 text-xs font-medium text-muted-foreground'>最近使用</TableHead>
                <TableHead className='h-11 px-5 text-xs font-medium text-muted-foreground'>启用</TableHead>
                <TableHead className='h-11 w-16 px-5 text-right text-xs font-medium text-muted-foreground'>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.length === 0 ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={8} className='h-28 text-center text-sm text-muted-foreground'>
                    暂无 API Key
                  </TableCell>
                </TableRow>
              ) : (
                keys.map((k) => (
                  <TableRow key={k.id} className='border-border/40 hover:bg-muted/35'>
                    <TableCell className='px-5 py-3.5'>
                      <div className='flex items-center gap-2'>
                        <div className='flex h-8 w-8 items-center justify-center rounded-xl bg-muted text-muted-foreground'>
                          <KeyRound className='h-3.5 w-3.5' />
                        </div>
                        <span className='text-[13.5px] font-medium'>{k.label}</span>
                        {k.builtin ? (
                          <span className='pill-soft-primary rounded-full px-2 py-0.5 text-[10.5px] font-medium'>
                            内置
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className='px-5 py-3.5 font-mono text-xs text-muted-foreground'>
                      {k.key_preview}
                    </TableCell>
                    <TableCell className='px-5 py-3.5'>
                      <span className='rounded-lg bg-muted/70 px-2 py-0.5 text-xs font-medium'>
                        {k.pool_id}
                      </span>
                    </TableCell>
                    <TableCell className='px-5 py-3.5 text-xs font-medium tabular-nums'>
                      {k.max_rpm} / {k.max_concurrency}
                    </TableCell>
                    <TableCell className='px-5 py-3.5 text-xs tabular-nums'>
                      <span className='font-medium'>{k.total_requests}</span>
                      {k.total_blocked > 0 ? (
                        <span className='pill-soft-bad ml-2 rounded-full px-2 py-0.5 text-[10.5px] font-medium'>
                          拦 {k.total_blocked}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className='px-5 py-3.5 text-xs text-muted-foreground tabular-nums'>
                      {k.last_used_at_ms ? formatTime(k.last_used_at_ms) : '-'}
                    </TableCell>
                    <TableCell className='px-5 py-3.5'>
                      <Switch checked={k.enabled} onCheckedChange={(v) => void toggleEnabled(k, v)} />
                    </TableCell>
                    <TableCell className='px-5 py-3.5 text-right'>
                      <Button
                        variant='ghost'
                        size='icon'
                        className='h-8 w-8 rounded-lg text-muted-foreground hover:bg-[#f31260]/10 hover:text-[#f31260]'
                        disabled={k.builtin}
                        onClick={() => void removeKey(k)}
                      >
                        <Trash2 className='h-3.5 w-3.5' />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className='rounded-2xl sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>新建客户 API Key</DialogTitle>
            <DialogDescription>服务端仅保存 SHA-256 哈希，明文只在签发瞬间展示一次</DialogDescription>
          </DialogHeader>
          <div className='space-y-4 py-2'>
            <div className='grid gap-1.5'>
              <Label className='text-xs text-muted-foreground'>客户名称 / 备注</Label>
              <Input
                placeholder='例如：研发团队 A'
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
              />
            </div>
            <div className='grid grid-cols-3 gap-3'>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>默认号池</Label>
                <Input
                  value={poolId}
                  onChange={(e) => setPoolId(e.target.value)}
                  className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                />
              </div>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>上限 RPM</Label>
                <Input
                  type='number'
                  min={1}
                  value={maxRpm}
                  onChange={(e) => setMaxRpm(e.target.value)}
                  className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                />
              </div>
              <div className='grid gap-1.5'>
                <Label className='text-xs text-muted-foreground'>最大并发</Label>
                <Input
                  type='number'
                  min={1}
                  value={maxConc}
                  onChange={(e) => setMaxConc(e.target.value)}
                  className='h-10 rounded-xl border-transparent bg-muted/60 focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-primary/20'
                />
              </div>
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <Button variant='ghost' className='rounded-xl' onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button
              className='rounded-xl bg-primary text-primary-foreground hover:bg-primary/90'
              disabled={busy}
              onClick={() => void createKey()}
            >
              确认签发
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(issuedSecret)} onOpenChange={(o) => !o && setIssuedSecret(null)}>
        <DialogContent className='rounded-2xl sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>请立即保存新密钥</DialogTitle>
            <DialogDescription>关闭此窗口后将无法再次查看完整明文</DialogDescription>
          </DialogHeader>
          <div className='flex items-center gap-2 rounded-2xl bg-muted/60 p-3.5'>
            <code className='flex-1 break-all font-mono text-xs'>{issuedSecret}</code>
            <Button
              size='icon'
              variant='secondary'
              className='h-9 w-9 shrink-0 rounded-xl'
              onClick={() => issuedSecret && void copySecret(issuedSecret)}
            >
              <Copy className='h-4 w-4' />
            </Button>
          </div>
          <DialogFooter>
            <Button
              className='w-full rounded-xl bg-primary text-primary-foreground hover:bg-primary/90'
              onClick={() => setIssuedSecret(null)}
            >
              我已保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
