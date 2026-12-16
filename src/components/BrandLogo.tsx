/**
 * Input: React 状态/引用/副作用钩子、@/lib/brandBlessings 30 句吉祥话洗牌抽签与 @/lib/avatarMilestones 18 档全机累计明暗双态像素头像资源。
 * Output: 导出 BrandLogo 可互动品牌徽标组件，按亮/暗模式与全机累计用量解锁档位无缝展示日夜像素少女形象，支持 1/2/3 连击渐进反馈与三连击单行胶囊吉祥话浮层（2 秒自动关闭）。
 * Pos: 全局品牌视觉与轻互动彩蛋入口，复用于主看板与重置日历顶栏（src/components/BrandLogo.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { AVATAR_MILESTONES, type AvatarMilestoneMeta } from "@/lib/avatarMilestones";
import { drawNextBlessing, type BlessingDeckState } from "@/lib/brandBlessings";
import { cn } from "@/lib/utils";

interface SparkParticle {
  id: number; // 粒子唯一键
  sx: number; // X 方向迸发偏移（px）
  sy: number; // Y 方向迸发偏移（px）
  color: string; // 像素四芒星主色
  size: number; // 像素星尺寸（px）
}

interface ActiveFortune {
  text: string; // 当前展示的吉祥话正文
  nonce: number; // 切换动画键
}

const COMBO_RESET_MS = 1800; // 1 击 / 2 击等待连点的窗口时长
const SPARK_TTL_MS = 680; // 星花粒子存活时长
const FORTUNE_AUTO_HIDE_MS = 2000; // 彩蛋单行祝福语 2 秒自动消失

const SPARK_SETS: Record<1 | 2 | 3, ReadonlyArray<Omit<SparkParticle, "id">>> = {
  1: [{ sx: 14, sy: -14, color: "#38bdf8", size: 10 }],
  2: [
    { sx: -16, sy: -14, color: "#4285f4", size: 10 },
    { sx: 16, sy: -16, color: "#fbbc05", size: 11 },
  ],
  3: [
    { sx: -22, sy: -14, color: "#4285f4", size: 12 },
    { sx: 0, sy: -24, color: "#38bdf8", size: 13 },
    { sx: 22, sy: -14, color: "#34a853", size: 12 },
    { sx: -20, sy: 10, color: "#fbbc05", size: 10 },
    { sx: 20, sy: 10, color: "#ea4335", size: 10 },
    { sx: 0, sy: 20, color: "#a855f7", size: 10 },
  ],
};

/** 极简内联 2D 像素四芒星粒子（零 emoji） */
function PixelStarSvg({ color, size }: { color: string; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 8 8" aria-hidden="true" shapeRendering="crispEdges">
      <rect x="3" y="0" width="2" height="8" fill={color} />
      <rect x="0" y="3" width="8" height="2" fill={color} />
      <rect x="2" y="2" width="4" height="4" fill={color} />
      <rect x="3" y="3" width="2" height="2" fill="#ffffff" fillOpacity="0.85" />
    </svg>
  );
}

/**
 * 职责：渲染 MiTok 2D 像素少女徽标（随亮/暗模式与当前周期用量里程碑自动切换专属装扮）；点击 1/2/3 下呈现渐进弹跳与像素星花，第 3 下弹出纯单句随机吉祥话并在 2 秒后自动关闭。
 * 参数：className — 可选图标尺寸覆写类名；avatar — 当前生效的里程碑头像配置（默认初心版）。
 * 返回值：带极简隐藏彩蛋的明暗双态品牌徽标节点。
 */
export function BrandLogo({
  className,
  avatar = AVATAR_MILESTONES[0],
  resolvedMode,
}: {
  className?: string;
  avatar?: AvatarMilestoneMeta;
  resolvedMode?: "light" | "dark";
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const comboRef = useRef<number>(0);
  const comboTimerRef = useRef<number | null>(null);
  const sparkTimerRef = useRef<number | null>(null);
  const fortuneTimerRef = useRef<number | null>(null);
  const seqRef = useRef<number>(0);
  const deckRef = useRef<BlessingDeckState | null>(null);

  const [hitVisual, setHitVisual] = useState<{ stage: 0 | 1 | 2 | 3; nonce: number }>({ stage: 0, nonce: 0 });
  const [sparks, setSparks] = useState<SparkParticle[]>([]);
  const [fortune, setFortune] = useState<ActiveFortune | null>(null);

  const clearFortune = useCallback(() => {
    if (fortuneTimerRef.current !== null) {
      window.clearTimeout(fortuneTimerRef.current);
      fortuneTimerRef.current = null;
    }
    setFortune(null);
  }, []);

  // 0. 组件卸载时清理全部计时器
  useEffect(() => {
    return () => {
      if (comboTimerRef.current !== null) window.clearTimeout(comboTimerRef.current);
      if (sparkTimerRef.current !== null) window.clearTimeout(sparkTimerRef.current);
      if (fortuneTimerRef.current !== null) window.clearTimeout(fortuneTimerRef.current);
    };
  }, []);

  // 0.1. 气泡展示期间点击外部或按 Esc 可提前静默关闭
  useEffect(() => {
    if (!fortune) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        clearFortune();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") clearFortune();
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [fortune, clearFortune]);

  const emitSparks = useCallback((stage: 1 | 2 | 3) => {
    const baseId = ++seqRef.current * 10;
    const nextSparks = SPARK_SETS[stage].map((spec, idx) => ({ ...spec, id: baseId + idx }));
    setSparks(nextSparks);
    if (sparkTimerRef.current !== null) window.clearTimeout(sparkTimerRef.current);
    sparkTimerRef.current = window.setTimeout(() => {
      setSparks([]);
      sparkTimerRef.current = null;
    }, SPARK_TTL_MS);
  }, []);

  const revealNextFortune = useCallback(() => {
    const drawn = drawNextBlessing(deckRef.current);
    deckRef.current = drawn.nextState;
    setFortune({ text: drawn.text, nonce: ++seqRef.current });
    if (fortuneTimerRef.current !== null) window.clearTimeout(fortuneTimerRef.current);
    fortuneTimerRef.current = window.setTimeout(() => {
      setFortune(null);
      fortuneTimerRef.current = null;
    }, FORTUNE_AUTO_HIDE_MS);
  }, []);

  const handleLogoClick = useCallback(() => {
    if (comboTimerRef.current !== null) {
      window.clearTimeout(comboTimerRef.current);
      comboTimerRef.current = null;
    }

    const nextStage = ((comboRef.current % 3) + 1) as 1 | 2 | 3;
    const nonce = ++seqRef.current;
    setHitVisual({ stage: nextStage, nonce });
    emitSparks(nextStage);

    if (nextStage < 3) {
      comboRef.current = nextStage;
      comboTimerRef.current = window.setTimeout(() => {
        comboRef.current = 0;
        comboTimerRef.current = null;
      }, COMBO_RESET_MS);
      return;
    }

    comboRef.current = 0;
    revealNextFortune();
  }, [emitSparks, revealNextFortune]);

  const animClass =
    hitVisual.stage === 1
      ? "mitok-logo-hit-1"
      : hitVisual.stage === 2
        ? "mitok-logo-hit-2"
        : hitVisual.stage === 3
          ? "mitok-logo-hit-3"
          : "";

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        onClick={handleLogoClick}
        aria-label="MiTok"
        className="group relative flex shrink-0 cursor-pointer items-center justify-center rounded-lg p-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)]"
      >
        <span
          key={hitVisual.nonce}
          className={cn(
            "inline-flex shrink-0 items-center justify-center transition-transform duration-150 group-hover:scale-105",
            animClass
          )}
        >
          {resolvedMode ? (
            <img
              src={resolvedMode === "dark" ? avatar.darkSrc : avatar.lightSrc}
              alt="MiTok"
              data-logo-variant={resolvedMode}
              data-avatar-tier={avatar.id}
              width={32}
              height={32}
              decoding="async"
              draggable={false}
              className={cn("block size-7 shrink-0 select-none object-contain sm:size-8", className)}
            />
          ) : (
            <>
              <img
                src={avatar.lightSrc}
                alt="MiTok"
                data-logo-variant="light"
                data-avatar-tier={avatar.id}
                width={32}
                height={32}
                decoding="async"
                draggable={false}
                className={cn("block size-7 shrink-0 select-none object-contain dark:hidden sm:size-8", className)}
              />
              <img
                src={avatar.darkSrc}
                alt="MiTok"
                data-logo-variant="dark"
                data-avatar-tier={avatar.id}
                width={32}
                height={32}
                decoding="async"
                draggable={false}
                className={cn("hidden size-7 shrink-0 select-none object-contain dark:block sm:size-8", className)}
              />
            </>
          )}
        </span>
        {sparks.length > 0 && (
          <span className="pointer-events-none absolute inset-0 overflow-visible" aria-hidden="true">
            {sparks.map((s) => (
              <span
                key={s.id}
                className="mitok-spark absolute top-1/2 left-1/2"
                style={{ "--sx": `${s.sx}px`, "--sy": `${s.sy}px` } as CSSProperties}
              >
                <PixelStarSvg color={s.color} size={s.size} />
              </span>
            ))}
          </span>
        )}
      </button>

      {fortune && (
        <div
          key={fortune.nonce}
          role="status"
          aria-live="polite"
          data-slot="mitok-blessing-popover"
          className="theme-popover-surface mitok-fortune-in pointer-events-none absolute top-full left-0 z-50 mt-2 max-w-[calc(100vw-24px)] rounded-full border px-3 py-1.5"
        >
          <p className="truncate whitespace-nowrap text-[12.5px] leading-none font-medium text-[var(--theme-text)]">
            {fortune.text}
          </p>
        </div>
      )}
    </div>
  );
}
