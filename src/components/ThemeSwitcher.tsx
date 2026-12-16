/**
 * Input: React 钩子、lucide-react 图标、@/lib/theme 主题预设与控制器类型、@/lib/avatarMilestones 18 档全机全局头像里程碑、@/lib/format Token 格式化、@/components/ui Button 与 Tooltip。
 * Output: 导出 ThemeSwitcher 顶栏主题配色弹窗与一键明暗切换组合控件（实时展示每套主题预览与全机累计 18 档头像装扮解锁栏）。
 * Pos: 全局顶栏外观定制入口组件，供主看板（App.tsx）与重置日历页（ResetCalendarPage.tsx）共同复用（src/components/ThemeSwitcher.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { Archive, Check, CloudDownload, Laptop, Lock, Monitor, Moon, Palette, Sun } from "lucide-react";
import {
  AVATAR_MILESTONES,
  isAvatarMilestoneUnlocked,
  type AvatarMilestoneController,
} from "@/lib/avatarMilestones";
import { formatExactNumber, formatTokens } from "@/lib/format";
import {
  THEME_PRESETS,
  type ThemeController,
  type ThemeMode,
} from "@/lib/theme";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** ThemeSwitcher 组件入参 */
export interface ThemeSwitcherProps {
  theme: ThemeController; // 由 useThemeState() 返回的主题状态与操作集合
  avatar?: AvatarMilestoneController; // 可选周期用量成就头像控制器
}

const MODE_OPTIONS: ReadonlyArray<{
  value: ThemeMode;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: "light", label: "浅色", Icon: Sun },
  { value: "dark", label: "深色", Icon: Moon },
  { value: "system", label: "跟随系统", Icon: Monitor },
];

/**
 * 职责：渲染顶栏「外观与主题」弹出面板与「一键明暗切换」快捷按钮，支持 3 种明暗模式与经典原版（默认）+ 7 套整站主题实时预览切换。
 * 思路：每张主题预览卡以 2×4 对称网格真实还原该主题的画布底色、卡片材质、圆角几何与 4 色数据图表缩略条；移动端（<640px）自动以视口安全居中浮层展示，杜绝窄屏裁切出屏。
 * 参数：props — theme 主题控制器实例。
 * 返回值：顶栏右侧主题操作按钮组节点。
 */
export function ThemeSwitcher({ theme, avatar }: ThemeSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [panelTop, setPanelTop] = useState(64);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const syncTop = () => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (rect) {
        setPanelTop(Math.max(48, Math.round(rect.bottom + 8)));
      }
    };
    syncTop();
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("resize", syncTop);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", syncTop);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const isDark = theme.resolvedMode === "dark";
  const activeSwatchColor = isDark
    ? theme.presetMeta.swatches.accentDark
    : theme.presetMeta.swatches.accent;

  return (
    <div ref={wrapRef} className="relative flex shrink-0 items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label="打开主题与外观设置"
            aria-expanded={open}
            aria-controls={panelId}
            aria-haspopup="dialog"
            onClick={() => setOpen((prev) => !prev)}
            className="h-7 w-7 p-0 text-xs font-medium sm:h-8 sm:w-8 lg:w-auto lg:gap-1.5 lg:px-2.5"
          >
            <Palette
              className="size-3.5 shrink-0 transition-colors"
              style={{ color: activeSwatchColor }}
              strokeWidth={open ? 2.3 : 1.9}
            />
            <span className="hidden lg:inline">{theme.presetMeta.name}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          外观主题 · {theme.presetMeta.name}
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={isDark ? "切换至浅色模式" : "切换至深色模式"}
            onClick={theme.toggleQuickMode}
            className="h-7 w-7 p-0 sm:h-8 sm:w-8"
          >
            {isDark ? (
              <Sun className="size-3.5 text-amber-400" />
            ) : (
              <Moon className="size-3.5 text-[var(--theme-text-secondary)]" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{isDark ? "切换浅色模式" : "切换深色模式"}</TooltipContent>
      </Tooltip>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="主题与外观设置"
          style={{ "--ts-top": `${panelTop}px` } as CSSProperties}
          className="theme-surface-solid fixed inset-x-3 top-[var(--ts-top)] z-50 max-h-[calc(100dvh-var(--ts-top)-12px)] overflow-y-auto border p-3.5 sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-2 sm:max-h-[calc(100dvh-5rem)] sm:w-[368px] sm:p-4"
        >
          {/* 1.1. 标题与当前生效标识 */}
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="text-[13px] font-semibold tracking-tight text-[var(--theme-text)]">
              外观与主题
            </div>
            <span className="theme-accent-pill inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium">
              <span
                className="size-1.5 rounded-full"
                style={{ backgroundColor: activeSwatchColor }}
              />
              {theme.presetMeta.name}
            </span>
          </div>

          {/* 1.2. 外观明暗模式三段切换 */}
          <div className="mb-3.5 space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--theme-text-muted)]">
              明暗模式
            </div>
            <div
              role="radiogroup"
              aria-label="外观明暗模式"
              className="grid grid-cols-3 gap-1 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-muted)] p-1"
            >
              {MODE_OPTIONS.map(({ value, label, Icon }) => {
                const selected = theme.mode === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => theme.setMode(value)}
                    className={`flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-all ${
                      selected
                        ? "border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] text-[var(--theme-accent-ink)] shadow-2xs"
                        : "border border-transparent text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
                    }`}
                  >
                    <Icon className="size-3 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 1.2.1. 头像装扮解锁栏（18 档 3×6 网格，白天 / 黑夜双套实时预览；按是否含远端同步动态区分「全机累计 / 本机累计」） */}
          {avatar && (() => {
            const hasPeerLifetime = (avatar.lifetimeBreakdown?.peerTokens ?? 0) > 0;
            const lifetimeScopeLabel = hasPeerLifetime ? "全机累计" : "本机累计";
            const scopeTitle = (
              <span className={`text-[11px] font-medium text-[var(--theme-text-muted)] ${hasPeerLifetime ? "" : "cursor-default"}`}>
                头像装扮 · {lifetimeScopeLabel} {formatTokens(avatar.lifetimeTokens)}
              </span>
            );
            return (
            <div className="mb-3.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                {hasPeerLifetime ? scopeTitle : (
                  <Tooltip>
                    <TooltipTrigger asChild>{scopeTitle}</TooltipTrigger>
                    <TooltipContent>仅统计当前设备本地全部历史（不含其他同步设备）</TooltipContent>
                  </Tooltip>
                )}
                <div className="flex items-center gap-1.5">
                  {avatar.preference !== "auto" && (
                    <button
                      type="button"
                      onClick={avatar.resetAuto}
                      className="cursor-pointer rounded border border-[var(--theme-border)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--theme-text-muted)] transition-colors hover:border-[var(--theme-accent)] hover:text-[var(--theme-accent-ink)]"
                    >
                      跟随最高
                    </button>
                  )}
                  <span className="font-mono text-[10px] tabular-nums text-[var(--theme-text-muted)]">
                    {AVATAR_MILESTONES.filter((m) => isAvatarMilestoneUnlocked(m.id, avatar.lifetimeTokens)).length}/
                    {AVATAR_MILESTONES.length}
                  </span>
                </div>
              </div>
              {avatar.lifetimeBreakdown &&
                (avatar.lifetimeBreakdown.peerTokens > 0 || (avatar.lifetimeBreakdown.archivedTokens ?? 0) > 0) && (
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10px] tabular-nums text-[var(--theme-text-muted)]">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex items-center gap-1">
                          <Laptop className="size-2.5 shrink-0 opacity-75" strokeWidth={2} />
                          <span>{formatTokens(avatar.lifetimeBreakdown.localTokens)}</span>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        本机在用：{formatExactNumber(avatar.lifetimeBreakdown.localTokens)} tokens
                      </TooltipContent>
                    </Tooltip>
                    {avatar.lifetimeBreakdown.peerTokens > 0 && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex items-center gap-1 text-[var(--theme-accent-ink)]">
                            <CloudDownload className="size-2.5 shrink-0 opacity-85" strokeWidth={2} />
                            <span>{formatTokens(avatar.lifetimeBreakdown.peerTokens)}</span>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          远端同步：{formatExactNumber(avatar.lifetimeBreakdown.peerTokens)} tokens
                        </TooltipContent>
                      </Tooltip>
                    )}
                    {(avatar.lifetimeBreakdown.archivedTokens ?? 0) > 0 && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex items-center gap-1 opacity-80">
                            <Archive className="size-2.5 shrink-0 opacity-75" strokeWidth={2} />
                            <span>{formatTokens(avatar.lifetimeBreakdown.archivedTokens ?? 0)}</span>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          停用历史：{formatExactNumber(avatar.lifetimeBreakdown.archivedTokens ?? 0)} tokens（已计入成就）
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                )}
              <div
                role="radiogroup"
                aria-label={`${lifetimeScopeLabel}头像装扮`}
                className="grid grid-cols-6 gap-1.5"
              >
                {AVATAR_MILESTONES.map((item) => {
                  const unlocked = isAvatarMilestoneUnlocked(item.id, avatar.lifetimeTokens);
                  const selected = avatar.active.id === item.id;
                  const tip = unlocked
                    ? `${item.name} · ${item.badge}`
                    : `${lifetimeScopeLabel}满 ${item.badge} 解锁（当前 ${formatTokens(avatar.lifetimeTokens)}）`;
                  return (
                    <Tooltip key={item.id}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          aria-label={tip}
                          data-avatar-option={item.id}
                          data-unlocked={unlocked ? "true" : "false"}
                          disabled={!unlocked}
                          onClick={() => unlocked && avatar.selectTier(item.id)}
                          className={`relative flex flex-col items-center gap-0.5 rounded-xl border px-1 py-1.5 transition-all ${
                            selected
                              ? "cursor-pointer border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] ring-1 ring-[var(--theme-accent)]"
                              : unlocked
                                ? "cursor-pointer border-[var(--theme-border)] bg-[var(--theme-surface)] hover:border-[var(--theme-border-strong)]"
                                : "cursor-not-allowed border-[var(--theme-border)] bg-[var(--theme-surface-muted)] opacity-50"
                          }`}
                        >
                          <img
                            src={isDark ? item.darkSrc : item.lightSrc}
                            alt={item.name}
                            width={28}
                            height={28}
                            decoding="async"
                            draggable={false}
                            className={`size-7 object-contain transition-transform ${
                              unlocked ? "group-hover:scale-105" : "grayscale"
                            }`}
                          />
                          <span className="font-mono text-[9px] leading-none font-medium tabular-nums text-[var(--theme-text-secondary)]">
                            {item.badge}
                          </span>
                          {!unlocked && (
                            <span className="absolute top-1 right-1 flex size-3 items-center justify-center rounded-full bg-[var(--theme-surface-solid)]/90 text-[var(--theme-text-muted)]">
                              <Lock className="size-2" strokeWidth={2.3} />
                            </span>
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{tip}</TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
            );
          })()}

          {/* 1.3. 经典原版（默认）+ 7 套鲜明风格主题 2x4 对称缩略图卡片 */}
          <div className="space-y-2">
            <div className="text-[11px] font-medium text-[var(--theme-text-muted)]">
              风格预设
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {THEME_PRESETS.map((item) => {
                const selected = theme.preset === item.id;
                const isFlatCanvas = item.id === "classic" || item.id === "tremor";
                const previewBg = isDark ? item.swatches.darkBg : item.swatches.lightBg;
                const previewCard = isDark ? item.swatches.darkCard : item.swatches.lightCard;
                const previewAccent = isDark ? item.swatches.accentDark : item.swatches.accent;
                const previewPalette = isDark
                  ? item.swatches.paletteDark
                  : item.swatches.paletteLight;
                const previewBorder = isDark
                  ? "rgba(255,255,255,0.14)"
                  : "rgba(15,23,42,0.12)";
                const miniRadius = Math.max(3, Math.round(item.radius * 0.45));
                const previewOverlay = isFlatCanvas
                  ? "none"
                  : item.id === "terminal"
                    ? `linear-gradient(${previewAccent}22 1px, transparent 1px), linear-gradient(90deg, ${previewAccent}22 1px, transparent 1px)`
                    : `radial-gradient(ellipse 90% 60% at 50% 0%, ${previewAccent}33, transparent 72%)`;

                return (
                  <button
                    key={item.id}
                    type="button"
                    data-theme-option={item.id}
                    aria-pressed={selected}
                    onClick={() => theme.setPreset(item.id)}
                    className={`group relative flex cursor-pointer flex-col gap-2 rounded-xl border p-2.5 text-left transition-all ${
                      selected
                        ? "border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] ring-1 ring-[var(--theme-accent)]"
                        : "border-[var(--theme-border)] bg-[var(--theme-surface)] hover:border-[var(--theme-border-strong)]"
                    }`}
                  >
                    {/* 真实画布 + 顶部氛围光 + 迷你卡片与四色柱图预览 */}
                    <div
                      className="flex h-13 w-full flex-col justify-between border p-1.5"
                      style={{
                        backgroundColor: previewBg,
                        borderColor: previewBorder,
                        borderRadius: `${miniRadius}px`,
                        backgroundImage: previewOverlay,
                        backgroundSize: item.id === "terminal" ? "10px 10px" : "100% 100%",
                      }}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className="h-1.5 w-7 rounded-full"
                          style={{ backgroundColor: previewAccent }}
                        />
                        <span className="flex items-center gap-0.5">
                          {previewPalette.map((c, cIdx) => (
                            <span
                              key={cIdx}
                              className="size-1.5 rounded-full"
                              style={{ backgroundColor: c }}
                            />
                          ))}
                        </span>
                      </div>

                      <div className="grid grid-cols-12 gap-1">
                        <div
                          className="col-span-7 flex h-6 items-end gap-1 border px-1.5 pb-1"
                          style={{
                            backgroundColor: previewCard,
                            borderColor: previewBorder,
                            borderRadius: `${Math.max(2, miniRadius - 2)}px`,
                          }}
                        >
                          {[65, 95, 50, 80].map((hPct, bIdx) => (
                            <span
                              key={bIdx}
                              className="flex-1 rounded-t-[2px]"
                              style={{
                                height: `${hPct}%`,
                                backgroundColor: previewPalette[bIdx],
                              }}
                            />
                          ))}
                        </div>
                        <div
                          className="col-span-5 flex h-6 flex-col justify-center gap-1 border px-1.5"
                          style={{
                            backgroundColor: previewCard,
                            borderColor: previewBorder,
                            borderRadius: `${Math.max(2, miniRadius - 2)}px`,
                          }}
                        >
                          <span
                            className="h-1 w-full rounded-full"
                            style={{ backgroundColor: previewPalette[0] }}
                          />
                          <span
                            className="h-1 w-3/4 rounded-full"
                            style={{ backgroundColor: previewPalette[1] }}
                          />
                          <span
                            className="h-1 w-1/2 rounded-full"
                            style={{ backgroundColor: previewPalette[2] }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-xs font-semibold text-[var(--theme-text)]">
                        {item.name}
                      </span>
                      {selected ? (
                        <span
                          className="flex size-4 shrink-0 items-center justify-center rounded-full"
                          style={{
                            backgroundColor: previewAccent,
                            color: "var(--theme-accent-contrast)",
                          }}
                        >
                          <Check className="size-2.5 stroke-[2.8]" />
                        </span>
                      ) : (
                        <span className="shrink-0 font-mono text-[9.5px] text-[var(--theme-text-muted)]">
                          {item.badge}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
