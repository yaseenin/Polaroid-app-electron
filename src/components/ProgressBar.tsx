import './ProgressBar.css'

type ProgressBarProps = { message: string; value?: number | null; showMessage?: boolean }

export function ProgressBar({ message, value = null, showMessage = true }: ProgressBarProps) {
  const determinate = typeof value === 'number' && Number.isFinite(value)
  const percentage = determinate ? Math.max(0, Math.min(100, value)) : null
  return (
    <div className="app-progress" role="status" aria-live="polite" aria-label={message}>
      {showMessage && <span className="app-progress-message">{message}</span>}
      <div className="app-progress-track" aria-hidden="true">
        <div className={`app-progress-fill${determinate ? '' : ' indeterminate'}`} style={percentage === null ? undefined : { width: `${percentage}%` }} />
      </div>
    </div>
  )
}
