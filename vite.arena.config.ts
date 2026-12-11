/**
 * Input: Vite 构建 API（defineConfig/loadEnv）、@vitejs/plugin-react、@tailwindcss/vite、src/lib/themeCss、public/ MiTok 像素 IP 资产与环境变量 PUBLIC_PATH/VITE_SUPABASE_*。
 * Output: 默认导出独立线上「Token 竞技台 & 家庭车」单页应用 Vite 构建配置，内联虚拟样式与 Base64 像素 IP 图并在构建时输出 dist-arena/join.sh 极短一键直连脚本。
 * Pos: 独立线上静态托管前端构建配置（vite.arena.config.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import path from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { buildArenaThemeCss } from "./src/lib/themeCss";

const VIRTUAL_TAILWIND_ID = "virtual:tailwind.css";
const RESOLVED_VIRTUAL_TAILWIND_ID = "\0virtual:tailwind.css";
const VIRTUAL_ASSETS_ID = "virtual:arena-assets";
const RESOLVED_VIRTUAL_ASSETS_ID = "\0virtual:arena-assets";

function loadPublicPngDataUri(filename: string): string {
  const buf = fs.readFileSync(path.resolve(import.meta.dirname, "public", filename));
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function shSafeDoubleQuote(val: string): string {
  return `"${String(val || "").replace(/['`$"\\;\r\n]/g, "")}"`;
}

/** 按构建期公开 Supabase 配置生成 dist-arena/join.sh，让线上弹窗仅展示一行 curl | bash 即可一键直连上榜 */
function buildArenaJoinScript(env: Record<string, string | undefined>): string {
  const url = String(env.VITE_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const anonKey = String(env.VITE_SUPABASE_ANON_KEY || "").trim();
  if (!url || anonKey.length < 20) return "";
  const authProvider = String(env.VITE_SUPABASE_AUTH_PROVIDER || "").trim();
  const providerLabel = String(env.VITE_SUPABASE_PROVIDER_LABEL || "云端账号").trim() || "云端账号";
  const fallbackRepoUrl = String(env.VITE_ARENA_FALLBACK_REPO_URL || "").trim();
  const rawArenaUrl = String(env.VITE_ARENA_URL || "").trim();
  const pubRepo = "https://github.com/ledondev520/hajimi_tok.git";
  const cloneClause = fallbackRepoUrl
    ? `git clone --depth 1 ${pubRepo} "$D" || git clone --depth 1 ${shSafeDoubleQuote(fallbackRepoUrl)} "$D"`
    : `git clone --depth 1 ${pubRepo} "$D"`;
  const args = [
    "--bootstrap --join",
    `--url ${shSafeDoubleQuote(url)}`,
    `--anon-key ${shSafeDoubleQuote(anonKey)}`,
    ...(authProvider ? [`--provider ${shSafeDoubleQuote(authProvider)}`] : []),
    ...(providerLabel ? [`--label ${shSafeDoubleQuote(providerLabel)}`] : []),
    ...(rawArenaUrl ? [`--arena-url ${shSafeDoubleQuote(rawArenaUrl)}`] : []),
  ];
  return [
    "#!/usr/bin/env bash",
    "set -e",
    'D="$HOME/mitok"',
    'if [ -d "$D/.git" ]; then',
    '  git -C "$D" pull --ff-only || true',
    "else",
    `  ${cloneClause}`,
    "fi",
    'cd "$D"',
    `node scripts/join-arena.mjs ${args.join(" ")} "$@"`,
    "",
  ].join("\n");
}

function virtualArenaPlugin(env: Record<string, string | undefined>): Plugin {
  return {
    name: "virtual-arena-entry",
    resolveId(id: string) {
      if (id === VIRTUAL_TAILWIND_ID) return RESOLVED_VIRTUAL_TAILWIND_ID;
      if (id === VIRTUAL_ASSETS_ID) return RESOLVED_VIRTUAL_ASSETS_ID;
      return null;
    },
    load(id: string) {
      if (id === RESOLVED_VIRTUAL_TAILWIND_ID) return buildArenaThemeCss();
      if (id === RESOLVED_VIRTUAL_ASSETS_ID) {
        // 直接把领奖台 128px 像素 IP 图内联为 Base64，logo 复用 <head> 中同一 favicon data URI 避免双份打包
        const podium = {
          1: { light: loadPublicPngDataUri("mitok-logo-3b.png"), dark: loadPublicPngDataUri("mitok-logo-3b-dark.png") },
          2: { light: loadPublicPngDataUri("mitok-logo-2b.png"), dark: loadPublicPngDataUri("mitok-logo-2b-dark.png") },
          3: { light: loadPublicPngDataUri("mitok-logo-1_5b.png"), dark: loadPublicPngDataUri("mitok-logo-1_5b-dark.png") },
        };
        return `export const ARENA_LOGO_SRC = (typeof document !== "undefined" && document.getElementById("mitok-arena-icon")?.getAttribute("href")) || "";\nexport const PODIUM_AVATARS = ${JSON.stringify(podium)};\n`;
      }
      return null;
    },
    transformIndexHtml(html: string) {
      const iconUri = loadPublicPngDataUri("mitok-arena-logo.png");
      let preconnectTag = "";
      try {
        const rawUrl = (env.VITE_SUPABASE_URL || "").trim();
        if (rawUrl) {
          const origin = new URL(rawUrl).origin;
          preconnectTag = `    <link rel="preconnect" href="${origin}" crossorigin />\n`;
        }
      } catch { /* ignore invalid env url */ }
      return html.replace(
        "</head>",
        `${preconnectTag}    <link id="mitok-arena-icon" rel="icon" type="image/png" href="${iconUri}" />\n  </head>`
      );
    },
    closeBundle() {
      // 将 dist-arena/arena-web/index.html 提到产物根目录 dist-arena/index.html，并生成同目录 join.sh
      const outDir = path.resolve(import.meta.dirname, "dist-arena");
      const nestedHtml = path.join(outDir, "arena-web", "index.html");
      if (fs.existsSync(nestedHtml)) {
        const html = fs.readFileSync(nestedHtml, "utf8").replace(/\.\.\/assets\//g, "./assets/");
        fs.writeFileSync(path.join(outDir, "index.html"), html, "utf8");
        fs.rmSync(path.join(outDir, "arena-web"), { recursive: true, force: true });
      }
      const joinScript = buildArenaJoinScript(env);
      if (joinScript) {
        fs.writeFileSync(path.join(outDir, "join.sh"), joinScript, { encoding: "utf8", mode: 0o755 });
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, import.meta.dirname, "VITE_"), ...process.env };
  return {
    base: env.PUBLIC_PATH || "./",
    publicDir: false,
    plugins: [virtualArenaPlugin(env), tailwindcss(), react()],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
    build: {
      outDir: path.resolve(import.meta.dirname, "dist-arena"),
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(import.meta.dirname, "arena-web/index.html"),
      },
    },
  };
});
