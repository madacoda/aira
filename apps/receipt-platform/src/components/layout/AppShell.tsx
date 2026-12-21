"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  BarChart3,
  ChevronDown,
  FileSpreadsheet,
  History,
  LogOut,
  Menu,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Receipt,
  Search,
  Sun,
  Upload,
  Wrench,
} from "lucide-react";
import { AiraMark } from "@/components/brand/AiraMark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ActorContext } from "@/lib/ports";
import { cn } from "cn";
import {
  applyThemePreference,
  readThemePreference,
  subscribeThemeChanges,
  type ThemePreference,
} from "@/lib/theme";
import { CommandMenu } from "./CommandMenu";
import { RECEIPTS_CHANGED_EVENT } from "./events";

// ponytail: focused inset workspace shell replaces shadcn's 700-line sidebar primitive (zero unused team switchers).
// ceiling: primary flat nav routes + 1 collapsible Tools submenu group + mobile Sheet. upgrade: adopt @shadcn/sidebar when multi-workspace switchers or deep nav trees are needed.

const NAV_LINKS = [
  { href: "/", label: "Insights", icon: BarChart3 },
  { href: "/receipts", label: "Receipts", icon: Receipt },
  { href: "/upload", label: "Upload", icon: Upload },
  { href: "/chat", label: "Ask", icon: MessageSquare },
] as const;

const TOOLS_LINKS = [
  { href: "/tools/parser-insight", label: "Parser Insight", icon: FileSpreadsheet },
  { href: "/activity", label: "Activity Log", icon: History },
] as const;

const THEME_ORDER: ThemePreference[] = ["system", "light", "dark"];
const THEME_LABELS: Record<ThemePreference, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

function ThemeIcon({ pref }: { pref: ThemePreference }) {
  if (pref === "light") return <Sun className="size-3.5" aria-hidden="true" />;
  if (pref === "dark") return <Moon className="size-3.5" aria-hidden="true" />;
  return <Monitor className="size-3.5" aria-hidden="true" />;
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const isLoginRoute = pathname === "/login";
  const [collapsed, setCollapsed] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [themePref, setThemePref] = useState<ThemePreference>("system");
  const [authInfo, setAuthInfo] = useState<{ auth_required: boolean; user: ActorContext | null } | null>(null);

  const fetchPending = useCallback(async () => {
    if (isLoginRoute) return;
    try {
      const res = await fetch("/api/receipts?status=needs_review&limit=1", { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as { total?: number };
      setPendingCount(Number(json.total ?? 0));
    } catch {
      // Ignore transient sidebar count fetch failure
    }
  }, [isLoginRoute]);

  useEffect(() => {
    if (isLoginRoute) return;
    const controller = new AbortController();
    fetch("/api/auth/me", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as { auth_required?: boolean; user?: ActorContext };
        setAuthInfo({
          auth_required: Boolean(json.auth_required),
          user: json.user ?? null,
        });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [isLoginRoute, pathname]);

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setAuthInfo((prev) => (prev ? { ...prev, user: null } : null));
    router.push("/login");
    router.refresh();
  }

  useEffect(() => {
    const initial = readThemePreference();
    queueMicrotask(() => {
      setThemePref(initial);
    });
    applyThemePreference(initial, false);
    return subscribeThemeChanges(setThemePref);
  }, []);

  useEffect(() => {
    const kickoff = setTimeout(() => void fetchPending(), 0);
    const onChanged = () => void fetchPending();
    window.addEventListener(RECEIPTS_CHANGED_EVENT, onChanged);
    return () => {
      clearTimeout(kickoff);
      window.removeEventListener(RECEIPTS_CHANGED_EVENT, onChanged);
    };
  }, [fetchPending, pathname]);

  // Global shortcuts: Cmd/Ctrl+K (palette), [ (toggle sidebar), and G+<key> chords
  useEffect(() => {
    let chordG = false;
    let chordTimer: ReturnType<typeof setTimeout> | null = null;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCmdOpen((prev) => !prev);
        return;
      }
      const target = event.target as HTMLElement | null;
      const inEditable =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable ||
        Boolean(target?.closest("dialog[open], [role='dialog']"));
      if (inEditable || event.metaKey || event.ctrlKey || event.altKey) return;

      const key = event.key.toLowerCase();
      if (key === "[") {
        event.preventDefault();
        setCollapsed((prev) => !prev);
        return;
      }
      if (chordG) {
        chordG = false;
        if (chordTimer) clearTimeout(chordTimer);
        if (key === "i") router.push("/");
        else if (key === "r") router.push("/receipts");
        else if (key === "u") router.push("/upload");
        else if (key === "a") router.push("/chat");
        else if (key === "p") router.push("/tools/parser-insight");
        else if (key === "l") router.push("/activity");
        return;
      }
      if (key === "g") {
        chordG = true;
        chordTimer = setTimeout(() => {
          chordG = false;
        }, 900);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (chordTimer) clearTimeout(chordTimer);
    };
  }, [router]);

  function handleThemeChange(next: ThemePreference) {
    setThemePref(next);
    applyThemePreference(next, true);
  }

  function cycleTheme() {
    const idx = THEME_ORDER.indexOf(themePref);
    handleThemeChange(THEME_ORDER[(idx + 1) % THEME_ORDER.length]!);
  }

  if (isLoginRoute) {
    return <>{children}</>;
  }

  const showUserControls = Boolean(
    authInfo?.user && (authInfo.auth_required || !authInfo.user.is_local_dev),
  );

  function renderNavItems(isCollapsed: boolean, onNavigate?: () => void) {
    return NAV_LINKS.map(({ href, label, icon: Icon }) => {
      const active = href === "/" ? pathname === "/" : pathname.startsWith(href);
      const showBadge = href === "/receipts" && pendingCount > 0;
      const link = (
        <Link
          key={href}
          href={href}
          onClick={onNavigate}
          aria-current={active ? "page" : undefined}
          className={cn(
            "group relative flex h-8 items-center rounded-md text-sm font-medium transition-colors",
            isCollapsed ? "justify-center px-0" : "gap-2.5 px-2.5",
            active
              ? "border border-border/80 bg-background text-foreground shadow-2xs"
              : "border border-transparent text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground",
          )}
        >
          <Icon
            className={cn(
              "size-4 shrink-0",
              active ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
            )}
            aria-hidden="true"
          />
          {!isCollapsed && (
            <>
              <span className="truncate">{label}</span>
              {showBadge && (
                <Badge
                  variant="outline"
                  className="ml-auto h-5 border-amber-300/80 bg-amber-50 px-1.5 font-mono text-[11px] font-semibold text-amber-800 tabular-nums dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-300"
                >
                  {pendingCount}
                </Badge>
              )}
            </>
          )}
          {isCollapsed && showBadge && (
            <span
              className="absolute top-1 right-1 size-2 rounded-full bg-amber-500 ring-2 ring-sidebar"
              aria-label={`${pendingCount} receipts need review`}
            />
          )}
        </Link>
      );

      if (isCollapsed) {
        return (
          <Tooltip key={href}>
            <TooltipTrigger render={link} />
            <TooltipContent side="right">
              {label}
              {showBadge ? ` (${pendingCount})` : ""}
            </TooltipContent>
          </Tooltip>
        );
      }
      return link;
    });
  }

  function renderToolsSection(isCollapsed: boolean, onNavigate?: () => void) {
    const anyToolActive = TOOLS_LINKS.some((item) => pathname.startsWith(item.href));
    if (isCollapsed) {
      return (
        <div className="mt-2 space-y-1">
          <Separator className="mb-2 opacity-70" />
          {TOOLS_LINKS.map(({ href, label, icon: Icon }) => {
            const active = pathname.startsWith(href);
            const link = (
              <Link
                key={href}
                href={href}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                aria-label={`Tools: ${label}`}
                className={cn(
                  "group relative flex h-8 items-center justify-center rounded-md text-sm font-medium transition-colors",
                  active
                    ? "border border-border/80 bg-background text-foreground shadow-2xs"
                    : "border border-transparent text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground",
                )}
              >
                <Icon
                  className={cn(
                    "size-4 shrink-0",
                    active ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
                  )}
                  aria-hidden="true"
                />
              </Link>
            );
            return (
              <Tooltip key={href}>
                <TooltipTrigger render={link} />
                <TooltipContent side="right">Tools · {label}</TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      );
    }

    const submenuId = onNavigate ? "mobile-tools-submenu" : "desktop-tools-submenu";
    return (
      <div className="mt-2">
        <Separator className="my-2 opacity-70" />
        <button
          type="button"
          aria-expanded={toolsOpen}
          aria-controls={submenuId}
          onClick={() => setToolsOpen((prev) => !prev)}
          className={cn(
            "flex h-7 w-full items-center gap-2 rounded-md px-2 text-[11px] font-semibold tracking-wider uppercase transition-colors hover:bg-sidebar-accent/70",
            anyToolActive ? "text-foreground" : "text-muted-foreground/85 hover:text-foreground",
          )}
        >
          <Wrench className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="flex-1 text-left">Tools</span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-150",
              toolsOpen ? "rotate-0" : "-rotate-90",
            )}
            aria-hidden="true"
          />
        </button>

        {toolsOpen && (
          <div id={submenuId} className="mt-1 ml-2.5 space-y-0.5 border-l border-border/80 pl-2.5">
            {TOOLS_LINKS.map(({ href, label, icon: Icon }) => {
              const active = pathname.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "group flex h-8 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium transition-colors",
                    active
                      ? "border border-border/80 bg-background text-foreground shadow-2xs"
                      : "border border-transparent text-sidebar-foreground/75 hover:bg-sidebar-accent hover:text-sidebar-foreground",
                  )}
                >
                  <Icon
                    className={cn(
                      "size-4 shrink-0",
                      active ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
                    )}
                    aria-hidden="true"
                  />
                  <span className="truncate">{label}</span>
                </Link>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-screen w-full flex-col bg-sidebar md:flex-row">
      {/* Desktop collapsible sidebar */}
      <aside
        aria-label="Primary sidebar"
        className={cn(
          "sticky top-0 hidden h-screen shrink-0 flex-col bg-sidebar transition-[width] duration-200 ease-out md:flex",
          collapsed ? "w-[56px]" : "w-[228px]",
        )}
      >
        <div
          className={cn(
            "flex h-14 items-center",
            collapsed ? "justify-center px-2" : "justify-between px-3.5",
          )}
        >
          <Link
            href="/"
            aria-label={collapsed ? "AIRA home" : undefined}
            className="flex items-center gap-2.5 text-foreground outline-none"
          >
            <AiraMark className="size-7 rounded-[7px] shadow-2xs" />
            {!collapsed && (
              <div className="flex items-baseline gap-1.5">
                <span className="text-sm font-semibold tracking-tight">AIRA</span>
                <span className="font-mono text-[10px] font-medium tracking-wider text-muted-foreground">
                  IDR·USD
                </span>
              </div>
            )}
          </Link>
        </div>

        <div className={cn("pb-3", collapsed ? "px-2" : "px-3")}>
          {collapsed ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() => setCmdOpen(true)}
                    aria-label="Search commands"
                    className="w-full bg-background/70 text-muted-foreground"
                  />
                }
              >
                <Search className="size-3.5" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent side="right">Search (⌘K)</TooltipContent>
            </Tooltip>
          ) : (
            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              className="flex h-8 w-full items-center gap-2 rounded-md border border-border/80 bg-background/80 px-2.5 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-background hover:text-foreground"
            >
              <Search className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="flex-1 text-left">Search...</span>
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                ⌘K
              </kbd>
            </button>
          )}
        </div>

        <nav aria-label="Main navigation" className={cn("flex flex-1 flex-col gap-1", collapsed ? "px-2" : "px-3")}>
          {renderNavItems(collapsed)}
          {renderToolsSection(collapsed)}
        </nav>

        <div className={cn("mt-auto space-y-1 p-2.5", collapsed && "flex flex-col items-center px-2")}>
          <Separator className="mb-2 opacity-60" />
          {showUserControls && authInfo?.user && (
            collapsed ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => void handleLogout()}
                      aria-label={`Sign out (${authInfo.user.email})`}
                      className="text-muted-foreground hover:text-foreground"
                    />
                  }
                >
                  <LogOut className="size-3.5" aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent side="right">
                  {authInfo.user.name} ({authInfo.user.email}) · Sign out
                </TooltipContent>
              </Tooltip>
            ) : (
              <div className="mb-1 flex items-center gap-2 rounded-md border border-border/70 bg-background/70 px-2 py-1.5">
                <div className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                  {(authInfo.user.name || authInfo.user.email).slice(0, 1).toUpperCase()}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-foreground">{authInfo.user.name}</div>
                  <div className="truncate text-[10px] text-muted-foreground">{authInfo.user.email}</div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => void handleLogout()}
                  aria-label="Sign out"
                  title="Sign out"
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                >
                  <LogOut className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            )
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size={collapsed ? "icon-sm" : "sm"}
                  onClick={cycleTheme}
                  aria-label={`Appearance: ${THEME_LABELS[themePref]}. Click to switch.`}
                  className={cn(
                    "text-muted-foreground hover:text-foreground",
                    !collapsed && "w-full justify-start gap-2 font-normal",
                  )}
                />
              }
            >
              <ThemeIcon pref={themePref} />
              {!collapsed && <span className="text-xs">Theme: {THEME_LABELS[themePref]}</span>}
            </TooltipTrigger>
            <TooltipContent side="right">Appearance: {THEME_LABELS[themePref]}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size={collapsed ? "icon-sm" : "sm"}
                  onClick={() => setCollapsed((prev) => !prev)}
                  aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
                  className={cn(
                    "text-muted-foreground hover:text-foreground",
                    !collapsed && "w-full justify-start gap-2 font-normal",
                  )}
                />
              }
            >
              {collapsed ? (
                <PanelLeftOpen className="size-3.5" aria-hidden="true" />
              ) : (
                <PanelLeftClose className="size-3.5" aria-hidden="true" />
              )}
              {!collapsed && <span className="text-xs">Collapse</span>}
            </TooltipTrigger>
            <TooltipContent side="right">{collapsed ? "Expand ([)" : "Collapse ([)"}</TooltipContent>
          </Tooltip>
        </div>
      </aside>

      {/* Mobile header */}
      <header className="sticky top-0 z-30 flex h-13 items-center justify-between border-b border-border bg-sidebar/95 px-3 backdrop-blur md:hidden">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setMobileOpen(true)}
            aria-label="Open navigation menu"
          >
            <Menu className="size-4" aria-hidden="true" />
          </Button>
          <Link href="/" className="flex items-center gap-2 text-foreground">
            <AiraMark className="size-7 rounded-[7px] shadow-2xs" />
            <span className="text-sm font-semibold tracking-tight">AIRA</span>
          </Link>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setCmdOpen(true)}
            aria-label="Search commands"
          >
            <Search className="size-4" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={cycleTheme}
            aria-label={`Appearance: ${THEME_LABELS[themePref]}`}
          >
            <ThemeIcon pref={themePref} />
          </Button>
        </div>
      </header>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-[248px] bg-sidebar p-3">
          <SheetHeader className="px-1 pt-1 pb-3">
            <SheetTitle className="flex items-center gap-2 text-sm font-semibold">
              <AiraMark className="size-7 rounded-[7px] shadow-2xs" />
              <span>AIRA</span>
              <span className="font-mono text-[10px] font-medium text-muted-foreground">IDR·USD</span>
            </SheetTitle>
          </SheetHeader>
          <nav aria-label="Mobile navigation" className="flex flex-col gap-1">
            {renderNavItems(false, () => setMobileOpen(false))}
            {renderToolsSection(false, () => setMobileOpen(false))}
          </nav>
          {showUserControls && authInfo?.user && (
            <div className="mt-4 border-t border-border pt-3">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">{authInfo.user.name}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{authInfo.user.email}</div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => void handleLogout()}
                >
                  <LogOut className="size-3" aria-hidden="true" /> Sign out
                </Button>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* Main inset ledger canvas */}
      <div className="flex min-w-0 flex-1 flex-col md:py-2 md:pr-2">
        <main className="flex-1 bg-background md:min-h-[calc(100vh-1rem)] md:rounded-xl md:border md:border-border/80 md:shadow-2xs">
          <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8">{children}</div>
        </main>
      </div>

      <CommandMenu
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        themePref={themePref}
        onThemeChange={handleThemeChange}
        pendingCount={pendingCount}
      />
    </div>
  );
}
