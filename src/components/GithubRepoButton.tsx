/**
 * Input: @/components/ui Button 与 Tooltip 基础组件。
 * Output: 导出 GITHUB_REPO_URL 常量与 GithubRepoButton 顶栏极简 GitHub 仓库跳转图标按钮。
 * Pos: 全局顶栏右上角开源仓库直达入口，供主看板（App.tsx）与重置日历页（ResetCalendarPage.tsx）共享（src/components/GithubRepoButton.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export const GITHUB_REPO_URL = "https://github.com/ledondev520/hajimi_tok";

/**
 * 职责：渲染顶栏右上角 GitHub 极简图标按钮，点击新标签页跳转至本项目 GitHub 仓库。
 * 返回值：带无障碍标签与悬浮提示的外链图标按钮节点。
 */
export function GithubRepoButton() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          size="xs"
          asChild
          className="group h-7 w-7 shrink-0 rounded-lg p-0 sm:h-8 sm:w-8"
        >
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="前往 GitHub 项目仓库"
          >
            <svg
              viewBox="0 0 16 16"
              fill="currentColor"
              aria-hidden="true"
              className="size-3.5 text-[var(--theme-text-secondary)] transition-colors group-hover:text-[var(--theme-text)]"
            >
              <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
            </svg>
          </a>
        </Button>
      </TooltipTrigger>
      <TooltipContent>GitHub 仓库</TooltipContent>
    </Tooltip>
  );
}
