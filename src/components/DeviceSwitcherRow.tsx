/**
 * Input: HostDeviceSummary 与 PeerSyncStatus 类型、@/lib/format 与 @/lib/quotaForecast 格式化工具、@/components/ui/tooltip 与 lucide-react 图标。
 * Output: 导出 DeviceSwitcherRow 多机设备横滑切换条组件（拆分展示「全部 + 本机 + 各活跃副机」及其在窗消耗与同步健康状态，支持一键切入单机独立视图与二次点击返回汇总）。
 * Pos: SourceSwitcherBar 配套多机设备行子视图层（src/components/DeviceSwitcherRow.tsx），将账号切换与设备切换解耦并保持单文件精炼。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { CloudDownload, Laptop, Monitor, X } from "lucide-react";
import type { HostDeviceSummary, PeerSyncStatus } from "@/types/telemetry";
import { formatDateTime, formatTokens, formatUsd } from "@/lib/format";
import { formatPeerAgeShort } from "@/lib/quotaForecast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** DeviceSwitcherRow 入参属性 */
export interface DeviceSwitcherRowProps {
  peerStatuses: PeerSyncStatus[]; // 当前视图下有数据的远端副机清单
  hostDevice?: HostDeviceSummary; // 当前视图下本机（宿主主机）在窗消耗摘要
  activePeer?: string; // 当前聚焦设备（"" 全部、"local" 本机、或具体 peerId）
  onSelectPeer?: (peerId: string) => void; // 切换单机视角回调
  localTotalTokens?: number; // 兼容旧快照无 hostDevice 时的本机 Token 兜底
}

/** 单个远端副机同步健康与单机视角切换徽标（常态线性图标、选中态加粗高亮，再次点击退出单机视角） */
function PeerStatusChip({
  peer,
  active = false,
  onToggle,
}: {
  peer: PeerSyncStatus;
  active?: boolean;
  onToggle?: () => void;
}) {
  const dotCls =
    peer.status === "online"
      ? "bg-emerald-500"
      : peer.status === "stale"
        ? "bg-amber-500"
        : "bg-slate-400 dark:bg-slate-500";
  const statusText =
    peer.status === "online" ? "在线" : peer.status === "stale" ? "同步滞后" : "离线";
  const chipCls = active
    ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] text-[var(--theme-text)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
    : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-secondary)] hover:border-[var(--theme-border-strong)] hover:bg-[var(--theme-surface-elevated)]";
  const content = (
    <>
      <span className={`size-1.5 shrink-0 rounded-full ${dotCls}`} />
      <CloudDownload
        className={`size-3 shrink-0 ${active ? "text-[var(--theme-accent-ink)]" : "text-[var(--theme-text-muted)]"}`}
        strokeWidth={active ? 2.3 : 1.75}
      />
      <span className={`max-w-[96px] truncate font-sans text-[11px] ${active ? "font-semibold" : "font-medium"} text-[var(--theme-text)]`}>
        {peer.label}
      </span>
      {typeof peer.estimatedCostUsd === "number" && peer.estimatedCostUsd > 0 && (
        <span className="shrink-0 font-mono text-[10.5px] font-medium text-[var(--theme-text)]">
          {formatUsd(peer.estimatedCostUsd)}
        </span>
      )}
      <span className="shrink-0 text-[10px] text-[var(--theme-text-muted)]">
        {formatPeerAgeShort(peer.ageMs).replace(/前$/, "")}
      </span>
      {active && <X className="size-2.5 shrink-0 text-[var(--theme-accent-ink)] opacity-75" strokeWidth={2.2} />}
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {onToggle ? (
          <button
            type="button"
            aria-pressed={active}
            aria-label={active ? `退出 ${peer.label} 独立视图` : `查看 ${peer.label} 独立数据`}
            onClick={onToggle}
            className={`inline-flex h-7 max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 font-mono text-[10.5px] whitespace-nowrap transition-colors tabular-nums ${chipCls}`}
          >
            {content}
          </button>
        ) : (
          <span className={`inline-flex h-7 max-w-full shrink-0 cursor-default items-center gap-1.5 rounded-lg border px-2 font-mono text-[10.5px] whitespace-nowrap tabular-nums ${chipCls}`}>
            {content}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
        <div className="flex items-center justify-between gap-4 font-semibold">
          <span>{peer.label}（{peer.peerId}）</span>
          <span className="font-mono text-[10px] opacity-80">{statusText}</span>
        </div>
        {(typeof peer.estimatedCostUsd === "number" || typeof peer.totalTokens === "number") && (
          <div className="font-mono text-[10.5px]">
            {typeof peer.estimatedCostUsd === "number" ? formatUsd(peer.estimatedCostUsd) : ""}
            {typeof peer.estimatedCostUsd === "number" && typeof peer.totalTokens === "number" ? " · " : ""}
            {typeof peer.totalTokens === "number" ? formatTokens(peer.totalTokens) : ""}
          </div>
        )}
        <div className="font-mono text-[10.5px]">
          最近同步：{peer.syncedAt ? formatDateTime(peer.syncedAt) : "未知"}（{formatPeerAgeShort(peer.ageMs)}）
        </div>
        <div className="text-[10.5px] opacity-85">
          在窗会话 {peer.conversationCount} 条 ·{" "}
          {peer.hasLifetimeBaseline ? "已同步全历史基线" : "待补充全历史基线（副机拉最新代码推一次即可）"}
        </div>
        {onToggle && (
          <div className="border-t border-white/15 pt-1 text-[10px] opacity-80">
            {active ? "当前仅显示该设备 · 再次点击返回全部汇总" : "点击单独查看该设备数据"}
          </div>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/** 多机设备横滑切换条：拆分展示「全部 + 本机 + 各活跃副机」与各自在窗消耗 */
export function DeviceSwitcherRow({
  peerStatuses,
  hostDevice,
  activePeer = "",
  onSelectPeer,
  localTotalTokens,
}: DeviceSwitcherRowProps) {
  const isAllDevices = !activePeer;
  const isLocalActive = activePeer === "local";
  const hostTok = hostDevice
    ? hostDevice.totalTokens
    : typeof localTotalTokens === "number"
      ? localTotalTokens
      : undefined;
  const hostCost = hostDevice?.estimatedCostUsd;
  const showHostChip = Boolean(
    isLocalActive ||
      !hostDevice ||
      hostDevice.conversationCount > 0 ||
      hostDevice.totalTokens > 0 ||
      (typeof localTotalTokens === "number" && localTotalTokens > 0)
  );
  const allDevicesCost =
    (typeof hostCost === "number" ? hostCost : 0) +
    peerStatuses.reduce((sum, p) => sum + (typeof p.estimatedCostUsd === "number" ? p.estimatedCostUsd : 0), 0);

  const hostChipCls = isLocalActive
    ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] text-[var(--theme-text)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
    : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-secondary)] hover:border-[var(--theme-border-strong)] hover:bg-[var(--theme-surface-elevated)]";
  const hostContent = (
    <>
      <span className={`size-1.5 shrink-0 rounded-full ${isLocalActive ? "bg-[var(--theme-accent)]" : "bg-emerald-500"}`} />
      <Monitor
        className={`size-3 shrink-0 ${isLocalActive ? "text-[var(--theme-accent-ink)]" : "text-[var(--theme-text-muted)]"}`}
        strokeWidth={isLocalActive ? 2.3 : 1.75}
      />
      <span className={`font-sans text-[11px] ${isLocalActive ? "font-semibold" : "font-medium"} text-[var(--theme-text)]`}>
        本机
      </span>
      {typeof hostCost === "number" && hostCost > 0 ? (
        <span className="shrink-0 font-mono text-[10.5px] font-medium text-[var(--theme-text)]">{formatUsd(hostCost)}</span>
      ) : typeof hostTok === "number" && hostTok > 0 ? (
        <span className="shrink-0 font-mono text-[10px] text-[var(--theme-text-muted)]">{formatTokens(hostTok)}</span>
      ) : null}
      {isLocalActive && <X className="size-2.5 shrink-0 text-[var(--theme-accent-ink)] opacity-75" strokeWidth={2.2} />}
    </>
  );

  return (
    <section
      aria-label="多机设备切换"
      className="theme-account-rail flex flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border px-1.5 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-pressed={isAllDevices}
            onClick={onSelectPeer ? () => onSelectPeer("") : undefined}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-xs whitespace-nowrap transition-all tabular-nums ${
              onSelectPeer ? "cursor-pointer" : "cursor-default"
            } ${
              isAllDevices
                ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] font-semibold text-[var(--theme-text)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                : "border-transparent text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
            }`}
          >
            <span className={`size-1.5 shrink-0 rounded-full ${isAllDevices ? "bg-[var(--theme-accent)]" : "bg-[var(--theme-border-strong)]"}`} />
            <Laptop className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" />
            <span>全部</span>
            {!isAllDevices && allDevicesCost > 0 && (
              <span className="font-mono text-[11px] font-medium text-[var(--theme-text-secondary)]">
                {formatUsd(allDevicesCost)}
              </span>
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
          <div className="font-semibold">
            全部设备（{showHostChip ? "本机 + " : ""}{peerStatuses.length} 台副机）
          </div>
          {typeof hostTok === "number" && hostTok > 0 && (
            <div className="font-mono text-[10.5px]">
              本机已计入：{typeof hostCost === "number" && hostCost > 0 ? `${formatUsd(hostCost)} · ` : ""}
              {formatTokens(hostTok)}
            </div>
          )}
          <div className="text-[10.5px] opacity-80">点本机或副机单看对应设备</div>
        </TooltipContent>
      </Tooltip>

      <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--theme-border)]" />

      {showHostChip && (
        <Tooltip>
          <TooltipTrigger asChild>
            {onSelectPeer ? (
              <button
                type="button"
                aria-pressed={isLocalActive}
                aria-label={isLocalActive ? "退出本机独立视图" : "查看本机独立数据"}
                onClick={() => onSelectPeer(isLocalActive ? "" : "local")}
                className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 font-mono text-[10.5px] whitespace-nowrap transition-colors tabular-nums ${hostChipCls}`}
              >
                {hostContent}
              </button>
            ) : (
              <span className={`inline-flex h-7 shrink-0 cursor-default items-center gap-1.5 rounded-lg border px-2 font-mono text-[10.5px] whitespace-nowrap tabular-nums ${hostChipCls}`}>
                {hostContent}
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
            <div className="font-semibold">本机（主机）</div>
            {(typeof hostCost === "number" || typeof hostTok === "number") && (
              <div className="font-mono text-[10.5px]">
                {typeof hostCost === "number" ? formatUsd(hostCost) : ""}
                {typeof hostCost === "number" && typeof hostTok === "number" ? " · " : ""}
                {typeof hostTok === "number" ? formatTokens(hostTok) : ""}
              </div>
            )}
            {hostDevice && <div className="text-[10.5px] opacity-85">在窗会话 {hostDevice.conversationCount} 条</div>}
            {onSelectPeer && (
              <div className="border-t border-white/15 pt-1 text-[10px] opacity-80">
                {isLocalActive ? "当前仅显示本机 · 再次点击返回全部汇总" : "点击单独查看本机数据"}
              </div>
            )}
          </TooltipContent>
        </Tooltip>
      )}

      {peerStatuses.map((p) => {
        const isActive = Boolean(activePeer && activePeer === p.peerId);
        return (
          <PeerStatusChip
            key={p.peerId}
            peer={p}
            active={isActive}
            onToggle={onSelectPeer ? () => onSelectPeer(isActive ? "" : p.peerId) : undefined}
          />
        );
      })}
    </section>
  );
}
