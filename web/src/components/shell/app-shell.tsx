"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ExternalLink, LogOut, Moon, PanelLeft, type LucideIcon } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";

import { CommandPalette, type CommandItem } from "@/components/motion/command-palette";
import { AnimatedSidebarInset, AnimatedSidebarProvider } from "@/components/motion/animated-sidebar";
import { AppSidebar } from "@/components/shell/app-sidebar";
import { GITHUB_URL } from "@/components/shell/brand";
import { flattenNav, getNav } from "@/components/shell/nav-config";
import { TopBar } from "@/components/shell/top-bar";
import webConfig from "@/constants/common-env";
import { setSidebarCollapsed, toggleSidebar, useSidebarCollapsed } from "@/hooks/use-sidebar";
import { getValidatedAuthSession, invalidateValidatedAuthSession } from "@/lib/auth-session";
import { cn } from "@/lib/utils";
import { clearStoredAuthSession, type StoredAuthSession } from "@/store/auth";

/** ⌘K 里的"切换主题"：没有按钮坐标可做扩散动画，直接切换 */
function toggleThemeInstantly() {
  const root = document.documentElement;
  const dark = !root.classList.contains("dark");
  root.classList.toggle("dark", dark);
  root.dataset.theme = dark ? "dark" : "light";
  root.style.colorScheme = dark ? "dark" : "light";
  try {
    localStorage.setItem("chatgpt2api-theme", dark ? "dark" : "light");
  } catch {
    // 隐私模式下写入失败时只保留本次会话的状态
  }
}

/**
 * 应用外壳：beUI 侧栏 + 顶栏 + ⌘K 命令面板。
 * 未登录（/login 或会话尚未校验完）时只渲染页面本身；
 * 外壳元素以兄弟节点的形式按需出现，页面在树里的位置不变，切换时不会被重新挂载。
 */
export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const collapsed = useSidebarCollapsed();
  const [session, setSession] = useState<StoredAuthSession | null | undefined>(undefined);
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);

  useEffect(() => {
    let active = true;

    const load = async () => {
      if (pathname === "/login") {
        if (active) {
          setSession(null);
        }
        return;
      }

      const storedSession = await getValidatedAuthSession();
      if (active) {
        setSession(storedSession);
      }
    };

    void load();
    return () => {
      active = false;
    };
  }, [pathname]);

  const showChrome = pathname !== "/login" && Boolean(session);
  const nav = useMemo(() => (session ? getNav(session.role) : []), [session]);
  const baseUrl = typeof window === "undefined" ? "" : webConfig.apiUrl.replace(/\/$/, "") || window.location.origin;
  const handleLogout = useCallback(async () => {
    await clearStoredAuthSession();
    invalidateValidatedAuthSession();
    router.replace("/login");
  }, [router]);

  const commandItems = useMemo<CommandItem[]>(() => {
    const action = (id: string, label: string, icon: LucideIcon, onSelect: () => void, keywords?: string[]): CommandItem => ({
      id,
      label,
      group: "操作",
      icon,
      keywords,
      onSelect,
    });
    const pages: CommandItem[] = flattenNav(nav).map((item) => ({
      id: item.href,
      label: item.label,
      group: "页面",
      icon: item.icon,
      keywords: item.keywords,
      onSelect: () => router.push(item.href),
    }));
    return [
      ...pages,
      action("sidebar", "展开 / 收起侧栏", PanelLeft, toggleSidebar, ["sidebar"]),
      action("theme", "切换深色 / 浅色主题", Moon, toggleThemeInstantly, ["theme", "dark", "light"]),
      action("github", "打开 GitHub 仓库", ExternalLink, () => window.open(GITHUB_URL, "_blank", "noopener,noreferrer")),
      action("logout", "退出登录", LogOut, () => void handleLogout(), ["logout"]),
    ];
  }, [nav, router, handleLogout]);

  return (
    <AnimatedSidebarProvider
      open={!collapsed}
      onOpenChange={(open) => setSidebarCollapsed(!open)}
      className="h-dvh min-h-0 overflow-hidden"
      style={{ "--sidebar-width": "16rem", "--sidebar-width-icon": "4.75rem", "--sidebar-width-mobile": "17rem" }}
    >
      {showChrome && session ? (
        <AppSidebar
          nav={nav}
          pathname={pathname}
          session={session}
          baseUrl={baseUrl}
          onLogout={() => void handleLogout()}
        />
      ) : null}

      <AnimatedSidebarInset className="h-dvh min-h-0 bg-transparent pt-[env(safe-area-inset-top)]">
        {showChrome && session ? (
          <TopBar nav={nav} pathname={pathname} onOpenSearch={() => setIsPaletteOpen(true)} />
        ) : null}
        {/* 外层负责留白，内层负责滚动；避免 padding + h-full 叠出多余滚动条 */}
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto [&>*]:min-h-0",
            showChrome && "px-4 pt-5 pb-[calc(env(safe-area-inset-bottom)+1.25rem)] sm:px-6 md:pt-6 md:pr-7 md:pl-6",
          )}
        >
          {children}
        </div>
      </AnimatedSidebarInset>

      {showChrome ? (
        <CommandPalette
          items={commandItems}
          open={isPaletteOpen}
          onOpenChange={setIsPaletteOpen}
          placeholder="搜索页面或操作…"
          emptyMessage="没有匹配的页面或操作"
        />
      ) : null}
    </AnimatedSidebarProvider>
  );
}
