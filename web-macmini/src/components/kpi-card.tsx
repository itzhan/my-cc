import NumberFlow from '@number-flow/react'
import { cn } from '@/lib/utils'

export function KpiCard({
  label,
  value,
  suffix = '',
  hint,
  icon,
  tone = 'neutral',
}: {
  label: string
  value: number
  suffix?: string
  hint?: string
  icon?: React.ReactNode
  tone?: 'neutral' | 'primary' | 'ok' | 'warn' | 'bad'
}) {
  const iconClass =
    tone === 'ok'
      ? 'pill-soft-ok'
      : tone === 'warn'
        ? 'pill-soft-warn'
        : tone === 'bad'
          ? 'pill-soft-bad'
          : tone === 'primary'
            ? 'pill-soft-primary'
            : 'bg-muted text-muted-foreground'

  return (
    <div className='surface-card surface-card-hover p-5'>
      <div className='flex items-start justify-between gap-3'>
        <div className='space-y-1'>
          <p className='text-[13px] font-medium text-muted-foreground'>{label}</p>
          <div className='flex items-baseline gap-1.5 text-[28px] leading-tight font-semibold tabular-nums tracking-tight'>
            <NumberFlow value={value} />
            {suffix ? <span className='text-sm font-normal text-muted-foreground'>{suffix}</span> : null}
          </div>
        </div>
        {icon ? (
          <div className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl', iconClass)}>
            {icon}
          </div>
        ) : null}
      </div>
      {hint ? <p className='mt-3 text-xs text-muted-foreground'>{hint}</p> : null}
    </div>
  )
}
