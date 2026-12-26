/**
 * Input: React 状态/副作用钩子、@/types/telemetry CompactHookHealth 类型、@/lib/resilientFetch 页面恢复监听、@/lib/summaryCache 本机环回判定与 @/components/ui Button/Tooltip 基础组件。
 * Output: 导出 CompactHookIndicator 顶栏右上角极简上下文提醒绿/红状态灯按钮（动态展示当前阈值如 400K/300K，无弹窗，点击可切换关闭/修复/复检）。
 * Pos: 顶栏右上角极简自检指示灯组件，供主看板（App.tsx）挂载；非本机环回域名零请求静默跳过，本机未安装 Antigravity / T3 Code 自动隐藏（src/components/CompactHookIndicator.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useState } from "react";
import type { CompactHookHealth } from "@/types/telemetry";
import { bindPageResumeLifecycle } from "@/lib/resilientFetch";
import { isLoopbackOrigin } from "@/lib/summaryCache";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * 职责：在顶栏右上角渲染一颗极简 400K 绿/红状态灯按钮（正常绿色、异常红色，无任何弹窗）。
 * 思路：非本机环回来源直接跳过探测避免远程 404；本机悬浮 Tooltip 展示精炼原因，点击在可修复时触发一键修复，否则立即复检刷新灯色。
 * 返回值：紧凑状态灯按钮节点，或不可用时返回 null。
 */
export function CompactHookIndicator() {
  const [health, setHealth] = useState<CompactHookHealth | null>(null);
  const [supported, setSupported] = useState(() => isLoopbackOrigin());
  const [busy, setBusy] = useState(false);

  const fetchHealth = useCallback(async (force = false) => {
    if (!supported) return;
    try {
      const res = await fetch(force ? "/api/hook/compact/status?force=1" : "/api/hook/compact/status", {
        cache: "no-store",
      });
      if (res.status === 404 || res.status === 501) {
        setSupported(false);
        setHealth(null);
        return;
      }
      if (!res.ok) return;
      setHealth((await res.json()) as CompactHookHealth);
    } catch {
      /* 本地服务瞬断时保持上次状态 */
    }
  }, [supported]);

  useEffect(() => {
    if (!supported) return;
    void fetchHealth(false);
    const poll = () => {
      if (document.visibilityState === "visible") void fetchHealth(false);
    };
    const timer = window.setInterval(poll, 60_000);
    const unbind = bindPageResumeLifecycle(poll, () => undefined, 200);
    return () => {
      window.clearInterval(timer);
      unbind();
    };
  }, [fetchHealth, supported]);

  if (!supported || !health || health.status === "unavailable") {
    return null;
  }

  const isOk = health.status === "ok";
  const isDisabled = health.status === "disabled";
  const handleClick = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (isOk) {
        const res = await fetch("/api/hook/compact/disable", { method: "POST" });
        const data = (await res.json()) as CompactHookHealth;
        if (data && typeof data.status === "string") setHealth(data);
      } else if (health.canRepair) {
        const res = await fetch("/api/hook/compact/repair", { method: "POST" });
        const data = (await res.json()) as CompactHookHealth;
        if (data && typeof data.status === "string") setHealth(data);
      } else {
        await fetchHealth(true);
      }
    } catch {
      /* 忽略瞬断异常 */
    } finally {
      setBusy(false);
    }
  };

  const thresholdK = typeof health.thresholdK === "number" && health.thresholdK > 0 ? health.thresholdK : 400;
  const thresholdLabel = `${thresholdK}K`;
  const statusLabel = isOk
    ? "已开启"
    : isDisabled
      ? "已关闭"
      : health.status === "warn"
        ? "需注意"
        : "异常";
  const tooltipTitle = `${thresholdLabel} /compact 提醒 · ${statusLabel}`;
  const tooltipDetail = isOk
    ? `上下文达 ${thresholdLabel} 时提醒压缩 · 点击关闭`
    : isDisabled
      ? health.canRepair
        ? "点击重新开启（即刻生效）"
        : "已通过环境变量禁用"
      : health.lastErrorSnippet
        ? `${health.summary}：${health.lastErrorSnippet}`
        : health.summary;
  const tooltipAction = isOk || isDisabled
    ? null
    : health.canRepair
      ? "点击一键修复"
      : "点击复检";
  const ariaLabel = tooltipAction
    ? `${tooltipTitle}，${tooltipDetail}，${tooltipAction}`
    : `${tooltipTitle}，${tooltipDetail}`;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy}
          onClick={() => void handleClick()}
          aria-label={ariaLabel}
          className={`h-7 w-7 shrink-0 gap-1.5 rounded-lg p-0 text-[11px] font-medium tabular-nums sm:h-8 sm:w-auto sm:px-2 ${
            isOk
              ? "border-emerald-500/35 bg-emerald-500/8 text-emerald-700 hover:bg-emerald-500/12 dark:text-emerald-300"
              : isDisabled
                ? "border-orange-500/45 bg-orange-500/10 text-orange-700 hover:bg-orange-500/15 dark:text-orange-300"
                : "border-red-500/45 bg-red-500/10 text-red-700 hover:bg-red-500/15 dark:text-red-300"
          }`}
        >
          <span className="relative flex size-2 shrink-0 items-center justify-center">
            {!isOk && !isDisabled && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" />
            )}
            <span
              className={`relative inline-flex size-2 rounded-full ${
                isOk
                  ? "bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.55)]"
                  : isDisabled
                    ? "bg-orange-500 shadow-[0_0_6px_rgba(249,115,22,0.6)]"
                    : "bg-red-500 shadow-[0_0_6px_rgba(239,68,68,0.65)]"
              }`}
            />
          </span>
          <span className="hidden sm:inline">{thresholdLabel}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs space-y-1 p-2.5 text-left text-[11px]">
        <div className="font-semibold">{tooltipTitle}</div>
        <div className={isOk ? "opacity-80" : "break-words opacity-90"}>{tooltipDetail}</div>
        {tooltipAction && <div className="opacity-75">{tooltipAction}</div>}
      </TooltipContent>
    </Tooltip>
  );
}
