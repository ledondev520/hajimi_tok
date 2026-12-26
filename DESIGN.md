# Design System: MiTok (HajimiTok) Telemetry & Quota Dashboard

Single source of truth for the visual hierarchy, token architecture, data visualization grammar, and responsive ergonomics of **MiTok (`hajimi_tok`)** — a local-first AntiGravity & multi-pool LLM token telemetry, quota calibration, reset calendar, and remote mirror dashboard.

---

## 1. Visual Theme & Atmosphere

- **Architectural FinOps Telemetry**: Inspired by Vercel, OpenRouter, and Tremor — clean, restrained, high-density engineering instrumentation built for glanceable multi-pool cost, cache efficiency, and quota pacing.
- **Zero-Clutter Materiality**: Rejects disjointed multi-colored KPI cards and heavy badge pills in favor of a single unified outer frame divided by `1px` structural hairlines, flat inline chart legends, `3px` micro-proportion bars, and monospace `tabular-nums` alignment.
- **Dual-Mode 8-Preset Virtual Token Engine**: Powered by Tailwind CSS v4 (`virtual:tailwind.css`) with zero physical `.css` files and 8 full-site light/dark presets (`classic` default, `tremor`, `mono`, `tokyo`, `claude`, `linear`, `stripe`, `terminal`). Canonical baseline is **Classic Light** (`#f8fafc` cool slate canvas, `#ffffff` crisp cards) paired with **Classic Dark** (`#020617` deep slate-navy canvas, `#0f172a` elevated surfaces).

---

## 2. Color Palette & Roles

### Primary Foundation (Classic Canonical)
- **Slate Mist Canvas (Light `#f8fafc` / Dark `#020617`)**: Root page viewport background providing subtle contrast behind elevated analytical surfaces.
- **Pure Instrument Surface (Light `#ffffff` / Dark `#0f172a`)**: Primary card, unified KPI strip, table, and calendar container fill.
- **Elevated / Muted Surface (Light `#f1f5f9` / Dark `#1e293b` & `#0b1220`)**: Segmented tab tracks, table headers, subtle hover backdrops, and micro-bar tracks.
- **Sticky Chrome Header (Light `rgba(255, 255, 255, 0.94)` / Dark `rgba(2, 6, 23, 0.92)`)**: Translucent sticky top navigation bar (`#f8fafc`/`#020617` solid fallback on touch/narrow mobile viewports).
- **Structural Hairline Border (Light `rgba(203, 213, 225, 0.85)` / Dark `rgba(30, 41, 59, 0.92)`)**: `1px` container outlines and KPI cell dividers; **Strong Hover Border** (`rgba(148, 163, 184, 0.70)` / `rgba(71, 85, 105, 0.85)`) on focus/hover.

### Accent & Interactive
- **Primary Indigo (`#4f46e5` Light / `#6366f1` Dark)**: Active controls, focus rings, primary action buttons, and active countdown dot.
- **Indigo Hover (`#4338ca` Light / `#818cf8` Dark)** and **Accent Ink (`#4338ca` Light / `#a5b4fc` Dark)**: High-contrast text/icon tint inside soft active pills.
- **Accent Soft Fill (`rgba(79, 70, 229, 0.10)` Light / `rgba(99, 102, 241, 0.16)` Dark)** with **Accent Border (`rgba(99, 102, 241, 0.30)` / `rgba(129, 140, 248, 0.36)`)**: Active tab triggers, selected source pills, and active filter chips.

### Typography & Text Hierarchy
- **Primary Ink (`#0f172a` Light / `#f8fafc` Dark)**: Hero KPI readouts, card titles, primary conversation titles, and bold USD cost values.
- **Secondary Slate (`#334155` Light / `#cbd5e1` Dark)**: Legend labels, table call counts, inactive tab hover states, and secondary descriptions.
- **Muted Telemetry (`#64748b` Light / `#94a3b8` Dark)**: Axis ticks, column headers, relative timestamps, token sub-values, and helper captions.

### Functional States & 8-Color Data Palette
- **Chart 1 — Indigo (`#6366f1` / `#818cf8`)**: Primary token volume & uncached new input tokens.
- **Chart 2 — Emerald (`#10b981` / `#34d399`)**: Prompt cache read/hit rate, healthy quota (`>=50%`), warm cache indicator, natural 7d reset, and online peer/hook status.
- **Chart 3 — Violet (`#8b5cf6` / `#a78bfa`)**: Output TPS velocity, thinking tokens, context compaction markers, and subagent badges.
- **Chart 4 — Amber (`#f59e0b` / `#fbbf24`)**: Equivalent USD cost, response output tokens, quota warning (`20–50%`), early/mid-cycle resets, stale peers, and `>=250K` context warning.
- **Chart 5 — Sky (`#0ea5e9` / `#38bdf8`)**: Sibling thread runs, grace-period quota allowance, and Arena TPS highlights.
- **Chart 6 — Rose (`#f43f5e` / `#fb7185`)**: Critical quota (`<20%`), 429 rate-limit hits, true cache-miss drops, `>=350K` high-context alerts, and paused/over-share family members.
- **Grid Line & Axis**: `rgba(148, 163, 184, 0.22)` (Light) / `rgba(148, 163, 184, 0.13)` (Dark) dashed `3 3` horizontal guides; `#64748b` / `#94a3b8` axis labels.

---

## 3. Typography Rules

- **UI Sans-Serif**: `"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif` with OpenType features `"cv02", "cv03", "cv04", "cv11"` and antialiased rendering.
- **Telemetry Monospace**: `"JetBrains Mono", "Geist Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` with mandatory `font-variant-numeric: tabular-nums` on every number, dollar figure, percentage, countdown, and timestamp.
- **Type Scale**:
  - **KPI Hero Metric**: `22px` mobile / `28px–30px` desktop, weight `600`, line-height `1.0`, tracking `-0.035em`, `tabular-nums`.
  - **Brand / Section Heading (`h1`, Dialog Title)**: `14px–16px`, weight `600`, tracking `-0.015em`.
  - **Card Title**: `13px–13.5px`, weight `600`, tracking `-0.01em`.
  - **Conversation Title / Primary Row**: `12.5px`, weight `500`, line-height `1.35`.
  - **Controls, Tabs, Filter Chips**: `11px–12px`, weight `500`.
  - **Axis Ticks, Micro-Badges, Keyboard Hints**: `9.5px–10.5px`, monospace `tabular-nums`.

---

## 4. Component Stylings

- **Sticky Navigation Header**: `max-w-[1320px]` bar (`py-2 sm:py-2.5`). Left cluster: `BrandLogo` + `MiTok` title + segmented pool switcher (`全部 / Claude / Gemini` with `kbd` `1/2/3`). Right cluster: `7d` cycle `<Select>` + live reset countdown pill + Family button + `400K` compact-hook dot indicator + `/calendar` link + Theme switcher + GitHub button. Controls are `28px` (`h-7`) on mobile, `32px` (`h-8`) on desktop, radius `8px`.
- **Dual-Rail Account & Peer Switcher (`SourceSwitcherBar`)**: Rounded-xl (`12px`) horizontal scroll rail (`scrollbar-width: none`) separating:
  1. **Accounts Row**: `全部` summary pill (strictly excluding isolated Claude subscription pools) + Antigravity / Pi Ultra / Independent Claude account pills displaying brand mark (Google 4-color G or Claude starburst), display alias, USD cost, and inline remaining quota `%`, plus an email privacy eye toggle.
  2. **Multi-Device Peer Row**: Decoupled horizontal strip with `全部` (local + peers) and per-device status chips (online green / stale amber / offline slate dot + relative sync age).
- **Unified 4-Column KPI Metric Strip (`KpiCards`)**: Single `rounded-xl` (`12px`) frame with `gap-px` hairline internal grid (`grid-cols-2 lg:grid-cols-4`). Each cell stacks: header label + secondary scope readout (`5h` / `今日` / `tok/s`) -> hero metric + WoW delta pill + real `74×28` SVG sparkline -> `3px` segmented proportion bar + compact monospace breakdown. First 3 cells act as keyboard-accessible smooth-scroll anchors to charts.
- **Contextual Quota Footer Bar (`KpiWeeklyQuotaBar` / `KpiThirdPartyQuotaBar` / `KpiClaudeQuotaBar`)**: Full-width `border-t` strip attached beneath the KPI grid so column heights remain aligned. Displays either editable 7d remaining `%` + refresh trigger + external `$` cost + full-cycle projection (`满额 ≈ $X · YM`), third-party Ultra `$200`/`$60` cap + 429 status, or independent Claude `5h + 7d` dual-window progress and per-account chips.
- **Bento Analytics Charts (`CacheHitRateCard`, `DailyUsageCard`, `ModelCallChart`, `CacheTtlPanel`)**: `rounded-xl` cards with uniform `188px–196px` SVG plots, 3 horizontal reference hairlines (`0 / 50% / 100%`), flat inline clickable model legends (no pill box clutter), `5px` top-rounded stacked bar columns (`DailyUsageCard`), adaptive-Y smooth lines (`CacheHitRateCard`), and `238px–250px` elevated floating hover popovers.
- **Main Conversation Explorer (`ConversationDesktopTable` & `ConversationMobileList`)**: Card header pairs count badge, active filter chips, icon-only anomaly quick-filters (warm cache flame, `<60%` low cache, `>=400K` context gauge, archive toggle, CSV/JSON export), `/` search input, and 3-card `Swarm / Orchestrator / 普通会话` comparison strip. Desktop (`>=768px`) renders a 6-column sortable table with right-aligned numeric columns and `3px` cost share bars; Mobile (`<768px`) renders zero-horizontal-scroll dual-row cards with a 4-option sort bar and expandable child rows.
- **Reset Calendar (`/calendar`) & Arena Leaderboard (`/arena`)**: 7-column Monday-first calendar grid using Google/Claude brand marks inside emerald (natural), dashed emerald (upcoming natural), and amber (early/mid-cycle) chips, paired with a reverse-chronological reset table. Arena view features a 4-col benchmark KPI grid, personal rank banner, tiered 3-column MiTok IP podium (`#2 / #1 / #3`), and ranked progress list.

---

## 5. Layout Principles

- **Container & Spacing System**: `max-w-[1320px]` centered container (`max-w-5xl` for Arena) on a strict `4px` / `8px` spacing scale; `16px` (`space-y-4` / `gap-4`) between major sections and bento columns; `12px–20px` card inner padding (`px-3 py-3 sm:px-5 sm:py-4.5`).
- **Desktop Canvas Standard (`1280×800`)**: Single-row sticky topbar -> compact account & peer rails -> optional collapsed/expanded Family Pool strip -> 4-column unified KPI strip + contextual quota footer -> 2-column symmetric chart bento (`CacheHitRateCard` | `DailyUsageCard`) -> full-width `TPS` velocity chart -> full-width 6-column `ConversationExplorer` table.
- **Mobile Adaptation (`390×844` baseline)**:
  - Sticky header wraps cleanly into 2 rows with `pt-[env(safe-area-inset-top)]`.
  - KPI strip collapses to `2×2` grid (`gap-px`), hiding decorative sparklines (`hidden sm:block`) to preserve hero numeral breathing room.
  - Charts stack `1-col` with `grid-cols-[minmax(0,1fr)_auto]` dual-row headers and touch-pinned inspect tooltips.
  - Conversation table switches at `768px` to `ConversationMobileList` cards; detail modal becomes a `76svh` safe-area bottom drawer.
  - **Ergonomic Target**: Raise interactive touch targets on mobile icon controls (`h-7 w-7` / `h-5.5` calibration inputs -> minimum `36px–44px` hit areas) and surface statistical scope & read-only status inline rather than hiding behind hover-only tooltips.

---

## 6. Design System Notes for Stitch Generation

- **Atmosphere Keywords**: Architectural FinOps telemetry, crisp Slate Mist `#f8fafc` / Deep Navy `#020617` canvas, unified `1px` hairline KPI strip, tabular monospace readouts, flat inline chart legends, high-signal low-noise density, Google/Claude brand-mark quota clarity.
- **Canonical Tokens to Preserve**: Canvas `#f8fafc` (light) / `#020617` (dark), Surface `#ffffff` / `#0f172a`, Primary Accent `#4f46e5` / `#6366f1`, Cache Emerald `#10b981`, Cost Amber `#f59e0b`, Thinking Violet `#8b5cf6`, Risk Rose `#f43f5e`, Card Radius `12px`, Control Radius `8px`.
- **Component Prompts for Future Prototypes**:
  1. *Unified Telemetry KPI Strip with Explicit Scope & Quota Pacing*: A single rounded-xl white card divided by `1px` slate hairlines into 4 equal columns (Total Tokens, Cache Hit Rate, Output & TPS, Equivalent Cost), each with a clear top scope subtitle, bold `28px` Inter/JetBrains Mono tabular number, compact WoW delta pill, smooth `74×28` inline sparkline, and `3px` micro-breakdown bar, anchored by a full-width quota calibration footer showing clear editable vs read-only state, official sync timestamp, burn-rate runway forecast badge, and full-cycle projection.
  2. *Dual-Column Analytics Bento with Clear Metric Attribution*: Two equal-height `12px`-rounded cards side by side — left card showing prompt cache hit rate curves with flat inline clickable model legends and TTL decay toggle, right card showing top-rounded stacked daily consumption bars with an explicit `Token | Cost ($)` segmented toggle and synchronized hover crosshair tooltip.
  3. *Mobile-First Telemetry Dashboard (`390px`)*: Compact 2-row sticky topbar with explicit active scope summary strip (Pool · Account · Cycle · Sync Freshness), scrollable account pill rail with visible quota progress rings, `2×2` hairline KPI grid with tappable info drawer (replacing hover-only tooltips), stacked charts with clear legend wrapping, and zero-horizontal-scroll dual-row conversation cards with `44px` tap targets.
