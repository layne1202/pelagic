import { useEffect, useState } from "react"
import { useShallow } from "zustand/shallow"
import { X } from "lucide-react"
import { Field, FieldLabel } from "@/components/ui/field"
import { Progress } from "@/components/ui/progress"
import { useGlobalStore } from "@/stores/GlobalStore"
import { translateStatus, useT } from "@/lib/i18n"
import { abortActiveLoad } from "@/lib/loadAbort"

export function Loading() {
  const { progress, status, setStatus, setProgress } = useGlobalStore(
    useShallow(s => ({ progress: s.progress, status: s.status, setStatus: s.setStatus, setProgress: s.setProgress }))
  )
  const { t } = useT()
  const zh = t.plot === "绘图"
  const [creepPct, setCreepPct] = useState(0)

  const indeterminate = !progress || progress <= 0

  // Smooth left-to-right progress ramp while waiting for initial server bytes / chunk header
  useEffect(() => {
    if (!status) {
      setCreepPct(0)
      return
    }
    if (!indeterminate) {
      return
    }
    setCreepPct(4)
    const id = window.setInterval(() => {
      setCreepPct((prev) => {
        if (prev >= 28) return prev
        return Math.min(28, prev + Math.max(0.6, (28 - prev) * 0.14))
      })
    }, 120)
    return () => window.clearInterval(id)
  }, [status, indeterminate])

  if (!status) return null

  const displayPct = indeterminate
    ? Math.max(4, Math.min(28, creepPct))
    : Math.max(Math.min(28, creepPct), Math.min(100, progress))

  const handleCancel = () => {
    abortActiveLoad()
    setStatus(null)
    setProgress(0)
  }

  return (
    <div className="fixed top-32 sm:top-12 right-4 z-50 w-56 sm:w-76 rounded-xl border border-border/60 bg-popover/85 backdrop-blur-xl px-3 py-2.5 shadow-lg">
      <Field className="w-full gap-1.5">
        <FieldLabel htmlFor="progress-loading" className="text-xs flex items-center gap-1.5">
          <span className="truncate">{translateStatus(status, t)}</span>
          <span className="ml-auto tabular-nums text-muted-foreground shrink-0">
            {indeterminate ? (zh ? "读取中…" : "Reading…") : `${progress}%`}
          </span>
          <button
            type="button"
            onClick={handleCancel}
            title={zh ? "取消加载" : "Cancel loading"}
            aria-label={zh ? "取消加载" : "Cancel loading"}
            className="ml-0.5 h-4 w-4 shrink-0 rounded inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors cursor-pointer"
          >
            <X className="size-3" />
          </button>
        </FieldLabel>
        <Progress value={displayPct} id="progress-loading" />
      </Field>
    </div>
  )
}