"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Box,
  Brain,
  ChevronDown,
  Download,
  Eraser,
  HeartPulse,
  Link2,
  LoaderCircle,
  LogIn,
  Pencil,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import { toast } from "sonner";

import { ConfirmPopover } from "@/components/arc/confirm-popover/confirm-popover";
import { CopyButton } from "@/components/arc/copy-button/copy-button";
import { Pagination } from "@/components/arc/pagination/pagination";
import { SelectionToolbar } from "@/components/arc/selection-toolbar/selection-toolbar";
import { SplitBar, type SplitSegment } from "@/components/arc/split-bar/split-bar";
import { StatusDot, type StatusDotStatus } from "@/components/arc/status-dot/status-dot";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { PageEnter } from "@/components/page-enter";
import { PageLoader } from "@/components/page-loader";
import { SearchInput } from "@/components/search-input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  cleanupAccounts,
  deleteAccounts,
  fetchAccountBriefs,
  fetchAccountsPage,
  fetchModels,
  fetchProxyPool,
  fetchRefreshProgress,
  fetchReLoginProgress,
  reLoginAccounts,
  refreshAccounts,
  resetAccountsHealth,
  testProxy,
  testProxyPoolEntry,
  updateAccount,
  updateAccountsMemory,
  type Account,
  type AccountBrief,
  type AccountCleanupMode,
  type AccountPageResponse,
  type AccountRefreshResponse,
  type AccountStatus,
  type Model,
  type ProxyPoolItem,
  type ProxyPoolPayload,
  type RefreshProgressResponse,
} from "@/lib/api";
import { SPRING_LAYOUT } from "@/lib/ease";
import {
  getProxyHealthMeta,
  isProxyUnavailable,
  maskProxyUrl,
  pickProxyPoolPayload,
  proxyPoolLabel,
} from "@/lib/proxy-pool";
import { useAuthGuard } from "@/lib/use-auth-guard";
import { cn } from "@/lib/utils";

import { AccountImportDialog } from "./components/account-import-dialog";

const accountStatusOptions: { label: string; value: AccountStatus | "all" }[] = [
  { label: "全部状态", value: "all" },
  { label: "正常", value: "正常" },
  { label: "限流", value: "限流" },
  { label: "异常", value: "异常" },
  { label: "禁用", value: "禁用" },
];

type StatusFilterValue = AccountStatus | "all" | "upload_limited";

/** 状态标签页：计数直接显示在标签上，代替原来的六张指标卡 */
const statusTabs: { label: string; value: StatusFilterValue }[] = [
  { label: "全部", value: "all" },
  { label: "正常", value: "正常" },
  { label: "限流", value: "限流" },
  { label: "上传限流", value: "upload_limited" },
  { label: "异常", value: "异常" },
  { label: "禁用", value: "禁用" },
];

const statusDotClass: Record<AccountStatus | "upload_limited", string> = {
  正常: "bg-success",
  限流: "bg-warning",
  upload_limited: "bg-warning",
  异常: "bg-destructive",
  禁用: "bg-muted-foreground",
};

const statusTextClass: Record<AccountStatus, string> = {
  正常: "text-success",
  限流: "text-warning",
  异常: "text-destructive",
  禁用: "text-muted-foreground",
};

const statusDotPreset: Record<AccountStatus, StatusDotStatus> = {
  正常: "online",
  限流: "away",
  异常: "busy",
  禁用: "offline",
};

const healthStateLabel: Record<string, string> = {
  healthy: "健康",
  degraded: "降级",
  probation: "观察",
  open: "熔断",
  half_open: "半开",
};

const emptySummary: PoolSummary = {
  total: 0,
  active: 0,
  limited: 0,
  abnormal: 0,
  disabled: 0,
  upload_limited: 0,
  upload_cache_entries: 0,
  quota: 0,
};
const emptyStatusCounts: AccountPageResponse["status_counts"] = {
  all: 0,
  正常: 0,
  限流: 0,
  upload_limited: 0,
  异常: 0,
  禁用: 0,
};

type PoolSummary = {
  total: number;
  active: number;
  limited: number;
  abnormal: number;
  disabled: number;
  upload_limited?: number;
  upload_cache_entries?: number;
  /** 正常账号的剩余额度合计 */
  quota: number;
};

function formatCompact(value: number) {
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}k`;
  }
  return String(Math.round(value));
}

function formatQuota(account: Account) {
  return String(Math.max(0, account.quota));
}

/** 表格里只放相对时间（1d 4h），绝对时间放进 title */
function formatRestoreAt(value?: string | null) {
  if (!value) {
    return { absolute: "—", relative: "" };
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return { absolute: value, relative: "" };
  }

  const diffMs = Math.max(0, date.getTime() - Date.now());
  const totalHours = Math.ceil(diffMs / (1000 * 60 * 60));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const relative = diffMs > 0 ? `${days}d ${hours}h` : "已到期";

  const pad = (num: number) => String(num).padStart(2, "0");
  const absolute = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

  return { absolute, relative };
}

function formatCreatedAt(raw?: string | null) {
  if (!raw) return "—";
  const date = new Date(`${raw}Z`);
  if (Number.isNaN(date.getTime())) return String(raw).slice(0, 10);
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function maskToken(token?: string) {
  if (!token) return "—";
  if (token.length <= 18) return token;
  return `${token.slice(0, 16)}...${token.slice(-8)}`;
}

function downloadTokens(accounts: { access_token: string }[]) {
  const content = `${accounts.map((account) => account.access_token).join("\n")}\n`;
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `accounts-${Date.now()}.txt`;
  link.click();
  URL.revokeObjectURL(url);
}

function displayAccountType(account: Account) {
  return account.type || "Free";
}

function displayAccountSource(account: Account) {
  const source = String(account.source_type || "").trim().toLowerCase();
  if (!source) {
    return "web";
  }
  if (source === "web") {
    return "web";
  }
  return source;
}

/** 健康分的展示信息；完整明细（成功率、延迟、最近错误等）放在 title 里悬停查看 */
function getHealthInfo(account: Account) {
  const score = account.health_score ?? 100;
  const state = account.health_state ?? "healthy";
  const label = healthStateLabel[state] ?? state;
  const colorClass =
    state === "open"
      ? "text-destructive"
      : state === "half_open" || state === "probation" || state === "degraded"
        ? "text-warning"
        : "text-success";
  const cooldownUntil = account.health_cooldown_until;
  const cooldownLeft =
    typeof cooldownUntil === "number" && cooldownUntil * 1000 > Date.now()
      ? Math.ceil(cooldownUntil - Date.now() / 1000)
      : 0;
  const tooltip = [
    `健康分 ${score}`,
    `状态 ${label}`,
    account.health_success_rate != null ? `成功率 ${(account.health_success_rate * 100).toFixed(1)}%` : null,
    account.health_latency_ms ? `延迟 ${(account.health_latency_ms / 1000).toFixed(1)}s` : null,
    account.health_consecutive_failures ? `连续失败 ${account.health_consecutive_failures}` : null,
    cooldownLeft > 0 ? `冷却剩余 ${Math.floor(cooldownLeft / 60)}分${cooldownLeft % 60}秒` : null,
    account.health_last_error ? `最近错误: ${account.health_last_error}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  return { score, label, colorClass, cooldownLeft, tooltip };
}

/** 页头标题旁的小指标 */
function HeaderStat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-full bg-muted px-2.5 text-xs whitespace-nowrap text-muted-foreground">
      {label}
      <span className="font-semibold text-foreground tabular-nums">{children}</span>
    </span>
  );
}

/** 编辑对话框里的池代理选项：名称 + 健康状态 */
function ProxyPoolOption({ item }: { item: ProxyPoolItem }) {
  const health = getProxyHealthMeta(item.health?.state);
  return (
    <SelectItem value={item.id}>
      <span className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", health.dotClass)} />
        <span className="truncate text-foreground">{proxyPoolLabel(item)}</span>
        <span className={cn("shrink-0 text-xs", health.textClass)}>{health.label}</span>
        {!item.enabled ? <span className="shrink-0 text-xs text-muted-foreground">已禁用</span> : null}
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{item.bound_count} 个账号</span>
      </span>
    </SelectItem>
  );
}

/** 列表里的代理列：池开启时显示绑定的代理名，代理禁用或异常时标「借用中」；池关闭时显示脱敏后的手填代理 */
function AccountProxyCell({
  account,
  poolEnabled,
  poolItemsById,
}: {
  account: Account;
  poolEnabled: boolean;
  poolItemsById: Map<string, ProxyPoolItem>;
}) {
  if (!poolEnabled) {
    const masked = maskProxyUrl(account.proxy);
    return masked ? (
      <span className="block max-w-[160px] truncate font-mono text-foreground/80" title={masked}>
        {masked}
      </span>
    ) : (
      <span className="text-muted-foreground">全局</span>
    );
  }

  const proxyId = account.proxy_id ?? "";
  if (!proxyId) {
    return <span className="text-muted-foreground" title="首次请求时自动分配">未绑定</span>;
  }
  const item = poolItemsById.get(proxyId);
  if (!item) {
    return <span className="text-muted-foreground" title={`代理 ${proxyId} 不在池中`}>已失效</span>;
  }
  const health = getProxyHealthMeta(item.health?.state);
  const borrowing = isProxyUnavailable(item);
  return (
    <span
      className="inline-flex max-w-[180px] items-center gap-1.5"
      title={[
        proxyPoolLabel(item),
        item.masked_url,
        `健康：${health.label}`,
        !item.enabled ? "代理已禁用" : null,
        borrowing ? "绑定的代理不可用，正在临时借用其他代理" : null,
      ]
        .filter(Boolean)
        .join("\n")}
    >
      <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", health.dotClass)} />
      <span className="truncate text-foreground/80">{proxyPoolLabel(item)}</span>
      {borrowing ? (
        <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-[10.5px]">
          借用中
        </Badge>
      ) : null}
    </span>
  );
}

function AccountsPageContent() {
  const didLoadRef = useRef(false);
  const hasLoadedListRef = useRef(false);
  const loadSeqRef = useRef(0);
  // 当前页的账号；全量统计由服务端返回
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [total, setTotal] = useState(0);
  const [serverPageCount, setServerPageCount] = useState(1);
  const [serverSummary, setServerSummary] = useState<PoolSummary>(emptySummary);
  const [serverStatusCounts, setServerStatusCounts] = useState(emptyStatusCounts);
  const [activity, setActivity] = useState({ inflight: 0, success: 0, fail: 0 });
  const [typeNames, setTypeNames] = useState<string[]>([]);
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [availableModels, setAvailableModels] = useState<Model[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState("10");
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [editStatus, setEditStatus] = useState<AccountStatus>("正常");
  const [editProxy, setEditProxy] = useState("");
  const [editProxyId, setEditProxyId] = useState("");
  // 代理池开启时，账号编辑改为从池里选择代理；拉取失败（例如后端尚不支持）按未开启处理
  const [proxyPool, setProxyPool] = useState<ProxyPoolPayload | null>(null);
  const [isTestingProxy, setIsTestingProxy] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingModels, setIsLoadingModels] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshingTokens, setRefreshingTokens] = useState<Set<string>>(new Set());
  const [isDeleting, setIsDeleting] = useState(false);
  const [isCleaning, setIsCleaning] = useState(false);
  const [isUpdatingMemory, setIsUpdatingMemory] = useState(false);
  const [memoryUpdatingTokens, setMemoryUpdatingTokens] = useState<Set<string>>(new Set());
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRelogining, setIsRelogining] = useState(false);
  const [isResettingHealth, setIsResettingHealth] = useState(false);
  const [progress, setProgress] = useState<{
    visible: boolean;
    current: number;
    total: number;
    message: string;
    email: string;
  }>({
    visible: false,
    current: 0,
    total: 0,
    message: "",
    email: "",
  });
  const progressRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // 批量刷新 / 恢复过程中的实时汇总，完成后清空，回到按 accounts 计算的 summary
  const [refreshSummary, setRefreshSummary] = useState<PoolSummary | null>(null);

  // 变更操作后回调里要用最新的页码/筛选条件，所以放进 ref 而不是闭包
  const listParamsRef = useRef({ page: 1, pageSize: 10, query: "", type: "all", status: "all" });
  listParamsRef.current = {
    page,
    pageSize: Number(pageSize),
    query: debouncedQuery,
    type: typeFilter,
    status: statusFilter,
  };

  const loadAccounts = async (silent = false) => {
    const seq = ++loadSeqRef.current;
    if (!silent) {
      setIsLoading(true);
    }
    try {
      const data = await fetchAccountsPage(listParamsRef.current);
      if (seq !== loadSeqRef.current) {
        return; // 已有更新的请求，丢弃过期响应
      }
      hasLoadedListRef.current = true;
      setAccounts(data.items);
      setTotal(data.total);
      setServerPageCount(data.page_count);
      setServerSummary(data.summary);
      setServerStatusCounts(data.status_counts);
      setActivity(data.activity);
      setTypeNames(data.types);
      if (data.page !== listParamsRef.current.page) {
        setPage(data.page); // 删除后当前页超出范围，服务端已修正
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "加载账户失败";
      toast.error(message);
    } finally {
      if (!silent && seq === loadSeqRef.current) {
        setIsLoading(false);
      }
    }
  };

  const loadProxyPool = async () => {
    try {
      const data = await fetchProxyPool();
      setProxyPool(pickProxyPoolPayload(data));
    } catch {
      /* 静默失败：保持旧的手填代理输入 */
    }
  };

  const loadModels = async () => {
    setIsLoadingModels(true);
    try {
      const data = await fetchModels();
      setAvailableModels(Array.isArray(data.data) ? data.data : []);
    } catch (error) {
      const message = error instanceof Error ? error.message : "加载模型列表失败";
      toast.error(message);
    } finally {
      setIsLoadingModels(false);
    }
  };

  useEffect(() => {
    if (didLoadRef.current) {
      return;
    }
    didLoadRef.current = true;
    void loadModels();
    void loadProxyPool();

    // 清理进度条定时器
    return () => {
      if (progressRef.current) clearInterval(progressRef.current);
    };
  }, []);

  // 搜索框输入防抖，避免每敲一个字符就请求一次
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(timer);
  }, [query]);

  // 页码 / 每页条数 / 筛选条件变化时向服务端取对应页
  useEffect(() => {
    void loadAccounts(hasLoadedListRef.current);
  }, [page, pageSize, debouncedQuery, typeFilter, statusFilter]);

  const poolEnabled = Boolean(proxyPool?.settings.enabled);
  const poolItems = useMemo(() => proxyPool?.items ?? [], [proxyPool]);
  const poolItemsById = useMemo(() => new Map(poolItems.map((item) => [item.id, item])), [poolItems]);

  const pageCount = Math.max(1, serverPageCount);
  const safePage = Math.min(page, pageCount);
  const startIndex = (safePage - 1) * Number(pageSize);
  const currentRows = accounts;
  const allCurrentSelected =
    currentRows.length > 0 && currentRows.every((row) => selectedIds.includes(row.access_token));

  const summary = serverSummary;

  const accountTypeOptions = useMemo(() => {
    const names = typeNames.includes(typeFilter) || typeFilter === "all" ? typeNames : [...typeNames, typeFilter];
    return [{ label: "全部类型", value: "all" }, ...names.map((type) => ({ label: type, value: type }))];
  }, [typeNames, typeFilter]);

  // 跨页勾选：选中的 token 直接保存在 selectedIds 里
  const selectedTokens = selectedIds;

  const paginationItems = useMemo(() => {
    const items: (number | "...")[] = [];
    const start = Math.max(1, safePage - 1);
    const end = Math.min(pageCount, safePage + 1);

    if (start > 1) items.push(1);
    if (start > 2) items.push("...");
    for (let current = start; current <= end; current += 1) items.push(current);
    if (end < pageCount - 1) items.push("...");
    if (end < pageCount) items.push(pageCount);

    return items;
  }, [pageCount, safePage]);

  /** 批量操作用的轻量账号列表；失败时返回空数组，调用方回退到服务端汇总 */
  const fetchBriefsSafe = async (filters: Parameters<typeof fetchAccountBriefs>[0] = {}): Promise<AccountBrief[]> => {
    try {
      return (await fetchAccountBriefs(filters)).items;
    } catch {
      return [];
    }
  };

  const handleRefreshAll = async () => {
    const briefs = await fetchBriefsSafe();
    await handleRefreshAccounts(briefs.map((item) => item.access_token));
  };

  const handleExportAll = async () => {
    try {
      const { items } = await fetchAccountBriefs();
      downloadTokens(items);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出失败");
    }
  };

  const handleDeleteAbnormal = async () => {
    await handleCleanup("remove_abnormal");
  };

  const handleCleanup = async (mode: AccountCleanupMode, tokens: string[] = []) => {
    setIsCleaning(true);
    try {
      const res = await cleanupAccounts(mode, tokens);
      if (mode.startsWith("remove_") && tokens.length > 0) {
        const tokenSet = new Set(tokens);
        setSelectedIds((prev) => prev.filter((id) => !tokenSet.has(id)));
      } else if (mode.startsWith("remove_")) {
        setSelectedIds([]);
      }
      await loadAccounts(true);

      if (mode === "remove_upload_limited") {
        toast.success(res.removed > 0 ? `已清理 ${res.removed} 个上传限流账号` : "当前没有上传限流账号需要清理");
      } else if (mode === "remove_rate_limited") {
        toast.success(res.removed > 0 ? `已清理 ${res.removed} 个限流账号` : "当前没有限流账号需要清理");
      } else if (mode === "remove_abnormal") {
        toast.success(res.removed > 0 ? `已清理 ${res.removed} 个异常账号` : "当前没有异常账号需要清理");
      } else if (mode === "clear_upload_limit") {
        toast.success(
          res.cleared > 0 || res.cache_cleared > 0
            ? `已重置 ${res.cleared} 个账号的上传冷却与健康状态（清理缓存 ${res.cache_cleared} 条）`
            : "当前没有需要重置的上传限流账号",
        );
      } else {
        toast.success(res.cache_cleared > 0 ? `已清空 ${res.cache_cleared} 条参考图上传缓存` : "当前没有可清理的上传缓存");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "清理失败";
      toast.error(message);
    } finally {
      setIsCleaning(false);
    }
  };

  const handleToggleMemory = async (enabled: boolean, tokens: string[] = []) => {
    const isSingle = tokens.length === 1;
    if (isSingle) {
      setMemoryUpdatingTokens((prev) => new Set(prev).add(tokens[0]));
    } else {
      setIsUpdatingMemory(true);
    }
    try {
      const res = await updateAccountsMemory(enabled, tokens);
      await loadAccounts(true);
      const label = enabled ? "开启" : "关闭";
      if (res.total === 0) {
        toast.info("当前没有可操作的账号");
      } else if (res.failed > 0) {
        const firstErr = res.errors[0]?.error;
        toast.error(
          `${label}记忆：成功 ${res.succeeded}/${res.total}，失败 ${res.failed}${firstErr ? `（${firstErr}）` : ""}`,
        );
      } else {
        toast.success(`已为 ${res.succeeded} 个账号${label}记忆功能`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${enabled ? "开启" : "关闭"}记忆失败`;
      toast.error(message);
    } finally {
      if (isSingle) {
        setMemoryUpdatingTokens((prev) => {
          const next = new Set(prev);
          next.delete(tokens[0]);
          return next;
        });
      } else {
        setIsUpdatingMemory(false);
      }
    }
  };

  const handleDeleteTokens = async (tokens: string[]) => {
    if (tokens.length === 0) {
      toast.error("请先选择要删除的账户");
      return;
    }

    setIsDeleting(true);
    try {
      const data = await deleteAccounts(tokens);
      const removedSet = new Set(tokens);
      setSelectedIds((prev) => prev.filter((id) => !removedSet.has(id)));
      await loadAccounts(true);
      toast.success(`删除 ${data.removed ?? 0} 个账户`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "删除账户失败";
      toast.error(message);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleResetHealth = async (tokens: string[]) => {
    if (tokens.length === 0) {
      toast.error("请先选择要重置健康状态的账户");
      return;
    }
    setIsResettingHealth(true);
    try {
      await resetAccountsHealth(tokens);
      await loadAccounts(true);
      toast.success(`已重置 ${tokens.length} 个账号的健康状态`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "重置健康状态失败";
      toast.error(message);
    } finally {
      setIsResettingHealth(false);
    }
  };

  const handleRefreshAccounts = async (accessTokens: string[]) => {
    if (accessTokens.length === 0) {
      toast.error("没有需要刷新的账户");
      return;
    }

    if (accessTokens.length === 1) {
      setRefreshingTokens((prev) => new Set([...prev, accessTokens[0]]));
      try {
        const { progress_id } = await refreshAccounts(accessTokens);
        // 单账号：轮询等待完成
        await pollRefreshProgress(progress_id, (progress) => {
          if (progress.done && progress.result) {
            void loadAccounts(true);
          }
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "刷新账户失败";
        toast.error(message);
      } finally {
        setRefreshingTokens((prev) => {
          const next = new Set(prev);
          next.delete(accessTokens[0]);
          return next;
        });
      }
      return;
    }

    setIsRefreshing(true);

    // 计算非选中账号的基数（统计卡片联动用）
    const selectedTokenSet = new Set(accessTokens);
    const briefs = await fetchBriefsSafe();
    const totalAccounts = briefs.length || serverSummary.total;
    const baseAccountsList = briefs.filter((a) => !selectedTokenSet.has(a.access_token));
    const baseActive = baseAccountsList.filter((a) => a.status === "正常").length;
    const baseLimited = baseAccountsList.filter((a) => a.status === "限流").length;
    const baseAbnormal = baseAccountsList.filter((a) => a.status === "异常").length;
    const baseDisabled = baseAccountsList.filter((a) => a.status === "禁用").length;
    const baseNormalAccounts = baseAccountsList.filter((a) => a.status === "正常");
    const baseQuotaNum = baseNormalAccounts.reduce((s, a) => s + Math.max(0, a.quota), 0);

    // 显示进度条（只显示当前任务，不含分类统计）
    const total = accessTokens.length;
    setProgress({
      visible: true,
      current: 0,
      total,
      message: "正在刷新账号信息...",
      email: "",
    });

    try {
      const { progress_id } = await refreshAccounts(accessTokens);

      // 轮询进度到完成
      const data = await new Promise<AccountRefreshResponse>((resolve, reject) => {
        const pollTimer = setInterval(async () => {
          try {
            const p = await fetchRefreshProgress(progress_id);
            if (p.done) {
              clearInterval(pollTimer);
              if (p.error) {
                reject(new Error(p.error));
                return;
              }
              if (!p.result) {
                reject(new Error("刷新结果为空"));
                return;
              }
              // 更新最终进度显示
              setProgress((prev) => ({
                ...prev,
                current: prev.total,
                message: "刷新完成",
              }));
              // 清除联动统计
              setRefreshSummary(null);
              resolve(p.result);
            } else {
              // 实时更新进度
              setProgress((prev) => ({
                ...prev,
                current: p.processed,
              }));
              // 实时更新统计卡片：基数 + 已刷新的累加结果
              const runningActive = baseActive + ((p.status_counts?.["正常"]) ?? 0);
              const runningLimited = baseLimited + ((p.status_counts?.["限流"]) ?? 0);
              const runningAbnormal = baseAbnormal + ((p.status_counts?.["异常"]) ?? 0);
              const runningDisabled = baseDisabled + ((p.status_counts?.["禁用"]) ?? 0);
              setRefreshSummary({
                total: totalAccounts,
                active: runningActive,
                limited: runningLimited,
                abnormal: runningAbnormal,
                disabled: runningDisabled,
                quota: baseQuotaNum + (p.total_quota ?? 0),
              });
            }
          } catch (err) {
            clearInterval(pollTimer);
            reject(err);
          }
        }, 300);
      });

      // 刷新完成，更新数据
      await loadAccounts(true);

      const relogined = data.relogined ?? 0;

      // 显示重新登录进度
      if (relogined > 0) {
        setProgress({
          visible: true,
          current: 0,
          total: relogined,
          message: `正在尝试对 ${relogined} 个账号进行移除异常状态`,
          email: "",
        });
        // 模拟重新登录进度
        let reCount = 0;
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            reCount += 1;
            if (reCount >= relogined) {
              clearInterval(timer);
              setProgress({
                visible: true,
                current: relogined,
                total: relogined,
                message: "移除异常状态完成",
                email: "",
              });
              setTimeout(() => setProgress({ visible: false, current: 0, total: 0, message: "", email: "" }), 800);
              resolve();
            } else {
              setProgress((prev) => ({ ...prev, current: reCount }));
            }
          }, 150);
          setTimeout(resolve, 2000);
        });
      } else {
        setProgress({
          visible: true,
          current: total,
          total,
          message: "刷新完成",
          email: "",
        });
        setTimeout(() => setProgress({ visible: false, current: 0, total: 0, message: "", email: "" }), 800);
      }

      if ((data.errors ?? []).length > 0) {
        const firstError = data.errors?.[0]?.error;
        toast.error(
          `刷新成功 ${data.refreshed} 个，失败 ${(data.errors ?? []).length} 个${firstError ? `，首个错误：${firstError}` : ""}`,
        );
      } else {
        toast.success(`刷新成功 ${data.refreshed} 个账户${relogined > 0 ? `，已触发 ${relogined} 个账号重新登录` : ""}`);
      }
    } catch (error) {
      setProgress({ visible: false, current: 0, total: 0, message: "", email: "" });
      setRefreshSummary(null);
      const message = error instanceof Error ? error.message : "刷新账户失败";
      toast.error(message);
    } finally {
      setIsRefreshing(false);
    }
  };

  const pollRefreshProgress = async (
    progressId: string,
    onUpdate: (p: RefreshProgressResponse) => void,
  ): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      const timer = setInterval(async () => {
        try {
          const p = await fetchRefreshProgress(progressId);
          if (p.done) {
            clearInterval(timer);
            if (p.error) {
              reject(new Error(p.error));
            } else {
              onUpdate(p);
              resolve();
            }
          }
        } catch (err) {
          clearInterval(timer);
          reject(err);
        }
      }, 500);
    });
  };

  const handleReLogin = async (accessTokens: string[]) => {
    if (accessTokens.length === 0) {
      toast.error("请先选择要恢复的账户");
      return;
    }

    // 只处理异常账号，过滤非异常账号（选中项可能跨页，状态从轻量列表里取）
    const briefs = await fetchBriefsSafe();
    const statusByToken = new Map(briefs.map((a) => [a.access_token, a.status]));
    const abnormalTokens = accessTokens.filter((token) => statusByToken.get(token) === "异常");

    if (abnormalTokens.length === 0) {
      toast.error("选中账号中没有异常账号");
      return;
    }

    if (abnormalTokens.length < accessTokens.length) {
      toast.info(`已过滤 ${accessTokens.length - abnormalTokens.length} 个非异常账号`);
    }

    setIsRelogining(true);

    // 计算非选中账号的基数（统计卡片联动用）
    const selectedTokenSet = new Set(abnormalTokens);
    const baseAccountsList = briefs.filter((a) => !selectedTokenSet.has(a.access_token));
    const baseActive = baseAccountsList.filter((a) => a.status === "正常").length;
    const baseLimited = baseAccountsList.filter((a) => a.status === "限流").length;
    const baseAbnormal = baseAccountsList.filter((a) => a.status === "异常").length;
    const baseDisabled = baseAccountsList.filter((a) => a.status === "禁用").length;

    // 显示进度条（真实进度）
    const total = abnormalTokens.length;
    setProgress({ visible: true, current: 0, total, message: "正在尝试恢复异常账号...", email: "" });

    try {
      const { progress_id } = await reLoginAccounts(abnormalTokens);

      // 轮询进度到完成
      await new Promise<void>((resolve, reject) => {
        const pollTimer = setInterval(async () => {
          try {
            const p = await fetchReLoginProgress(progress_id);
            if (p.done) {
              clearInterval(pollTimer);
              if (p.error) {
                reject(new Error(p.error));
                return;
              }
              setProgress((prev) => ({ ...prev, current: prev.total, message: "恢复流程已完成" }));
              setRefreshSummary(null);
              resolve();
            } else {
              // 实时更新进度
              const results = p.results ?? [];
              // 找到最新一条有错误的结果
              const lastErrorResult = [...results].reverse().find((r) => r.error);
              const emailHint = lastErrorResult
                ? `失败: ${lastErrorResult.token} ${lastErrorResult.error ?? ""}`
                : `已处理 ${p.processed}/${p.total}`;
              setProgress((prev) => ({
                ...prev,
                current: p.processed,
                email: emailHint,
                message: "正在尝试恢复异常账号...",
              }));

              // 实时更新统计卡片：基数 + 已处理的恢复结果
              let runningActive = baseActive;
              let runningAbnormal = baseAbnormal;
              let runningDisabled = baseDisabled;
              for (const r of results) {
                if (r.status === "成功") {
                  runningActive += 1;
                  runningAbnormal -= 1;
                } else if (r.status === "禁用") {
                  runningDisabled += 1;
                  runningAbnormal -= 1;
                }
                // "异常"或"跳过"：保持异常状态不变
              }
              setRefreshSummary({
                total: briefs.length || serverSummary.total,
                active: runningActive,
                limited: baseLimited,
                abnormal: runningAbnormal,
                disabled: runningDisabled,
                quota: summary.quota,
              });
            }
          } catch (err) {
            clearInterval(pollTimer);
            reject(err);
          }
        }, 300);
      });

      // 等待后台线程完成，再拉取最新数据
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      await loadAccounts(true);

      setProgress({
        visible: true,
        current: total,
        total,
        message: "恢复完成",
        email: "",
      });
      setTimeout(() => setProgress({ visible: false, current: 0, total: 0, message: "", email: "" }), 800);

      toast.success(`恢复流程已全部完成`);
    } catch (error) {
      setProgress({ visible: false, current: 0, total: 0, message: "", email: "" });
      setRefreshSummary(null);
      const message = error instanceof Error ? error.message : "重新登录失败";
      toast.error(message);
    } finally {
      setIsRelogining(false);
    }
  };

  const openEditDialog = (account: Account) => {
    setEditingAccount(account);
    setEditStatus(account.status);
    setEditProxy(account.proxy ?? "");
    setEditProxyId(account.proxy_id ?? "");
  };

  const handleTestPoolProxy = async () => {
    const item = poolItemsById.get(editProxyId);
    if (!item) {
      toast.error("请先选择代理");
      return;
    }
    setIsTestingProxy(true);
    try {
      const data = await testProxyPoolEntry(item.id);
      setProxyPool(pickProxyPoolPayload(data));
      if (data.result?.ok) {
        toast.success(`代理可用（${data.result.latency_ms} ms${data.result.exit_ip ? `，出口 ${data.result.exit_ip}` : ""}）`);
      } else {
        toast.error(`代理不可用：${data.result?.error ?? "未知错误"}`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "测试代理失败");
    } finally {
      setIsTestingProxy(false);
    }
  };

  const handleTestAccountProxy = async () => {
    if (poolEnabled) {
      await handleTestPoolProxy();
      return;
    }
    const candidate = editProxy.trim();
    if (!candidate) {
      toast.error("请先填写代理地址");
      return;
    }
    setIsTestingProxy(true);
    try {
      const data = await testProxy(candidate);
      data.result.ok
        ? toast.success(`代理可用（${data.result.latency_ms} ms，HTTP ${data.result.status}）`)
        : toast.error(`代理不可用：${data.result.error ?? "未知错误"}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "测试代理失败");
    } finally {
      setIsTestingProxy(false);
    }
  };

  const handleUpdateAccount = async () => {
    if (!editingAccount) {
      return;
    }

    setIsUpdating(true);
    try {
      const updates: Parameters<typeof updateAccount>[1] = { status: editStatus };
      if (poolEnabled) {
        // 池开启时只提交改过的绑定，不再发送旧的 proxy 字段
        if (editProxyId && editProxyId !== (editingAccount.proxy_id ?? "")) {
          updates.proxy_id = editProxyId;
        }
      } else if (editProxy.trim() !== (editingAccount.proxy ?? "").trim()) {
        updates.proxy = editProxy.trim();
      }
      await updateAccount(editingAccount.access_token, updates);
      await loadAccounts(true);
      setEditingAccount(null);
      toast.success("账号信息已更新");
    } catch (error) {
      const message = error instanceof Error ? error.message : "更新账号失败";
      toast.error(message);
    } finally {
      setIsUpdating(false);
    }
  };

  const toggleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...currentRows.map((item) => item.access_token)])));
      return;
    }
    setSelectedIds((prev) => prev.filter((id) => !currentRows.some((row) => row.access_token === id)));
  };

  const liveSummary = refreshSummary ?? summary;

  // 标签计数跟随搜索和类型筛选；没有筛选时用汇总，批量刷新过程中会实时跳动
  const statusCounts = useMemo<Record<StatusFilterValue, number>>(() => {
    if (!query.trim() && typeFilter === "all") {
      return {
        all: liveSummary.total,
        正常: liveSummary.active,
        限流: liveSummary.limited,
        upload_limited: liveSummary.upload_limited ?? serverStatusCounts.upload_limited ?? 0,
        异常: liveSummary.abnormal,
        禁用: liveSummary.disabled,
      };
    }
    return {
      ...serverStatusCounts,
      upload_limited: serverStatusCounts.upload_limited ?? 0,
    };
  }, [liveSummary, query, typeFilter, serverStatusCounts]);

  const poolActivity = useMemo(() => {
    const attempts = activity.success + activity.fail;
    return {
      inflight: activity.inflight,
      successRate: attempts > 0 ? `${((activity.success / attempts) * 100).toFixed(1)}%` : "—",
    };
  }, [activity]);

  const poolSegments = useMemo<SplitSegment[]>(
    () => [
      { id: "正常", label: "正常", value: liveSummary.active, color: "var(--success)" },
      { id: "限流", label: "限流", value: liveSummary.limited, color: "var(--warning)" },
      { id: "异常", label: "异常", value: liveSummary.abnormal, color: "var(--danger)" },
      { id: "禁用", label: "禁用", value: liveSummary.disabled, color: "var(--text-muted)" },
    ],
    [liveSummary.active, liveSummary.limited, liveSummary.abnormal, liveSummary.disabled],
  );

  const someCurrentSelected =
    !allCurrentSelected && currentRows.some((row) => selectedIds.includes(row.access_token));
  const isBusy = isLoading || isRefreshing || isDeleting || isCleaning || isUpdatingMemory;
  const uploadLimitedTotal = liveSummary.upload_limited ?? serverStatusCounts.upload_limited ?? 0;
  const uploadCacheTotal = liveSummary.upload_cache_entries ?? 0;
  const cleanableCount = uploadLimitedTotal + liveSummary.abnormal;

  return (
    <PageEnter className="space-y-3">
      <header className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2">
          <h1 className="text-xl leading-tight font-semibold tracking-tight text-foreground">号池管理</h1>
          <div className="flex flex-wrap items-center gap-1.5">
            <HeaderStat label="剩余额度">
              <AnimatedNumber value={liveSummary.quota} format={formatCompact} duration={0.9} />
            </HeaderStat>
            <HeaderStat label="在途">{poolActivity.inflight}</HeaderStat>
            <HeaderStat label="成功率">{poolActivity.successRate}</HeaderStat>
            {uploadLimitedTotal > 0 ? (
              <HeaderStat label="上传限流">
                <span className="text-warning">{uploadLimitedTotal}</span>
              </HeaderStat>
            ) : null}
            {uploadCacheTotal > 0 ? (
              <HeaderStat label="上传缓存">{uploadCacheTotal}</HeaderStat>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm" disabled={isBusy || serverSummary.total === 0}>
                {isUpdatingMemory ? (
                  <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
                ) : (
                  <Brain className="size-4 text-muted-foreground" />
                )}
                记忆开关
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[240px] space-y-1.5 p-2.5">
              <div className="px-1.5 pb-1 text-xs font-semibold text-foreground">ChatGPT 记忆功能（全号池）</div>
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-start font-normal"
                disabled={isBusy}
                onClick={() => void handleToggleMemory(false)}
              >
                全部关闭记忆
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-start font-normal"
                disabled={isBusy}
                onClick={() => void handleToggleMemory(true)}
              >
                全部开启记忆
              </Button>
              <p className="px-1.5 pt-1 text-[11px] leading-4 text-muted-foreground">
                调用 ChatGPT <code className="rounded bg-secondary px-1">m3m</code> 设置，自动联动「参考保存的记忆」与「参考历史对话」；可在列表中单独点击切换。
              </p>
            </PopoverContent>
          </Popover>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm" disabled={isBusy || serverSummary.total === 0}>
                <Sparkles className="size-4 text-muted-foreground" />
                一键清理
                {cleanableCount > 0 ? (
                  <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-warning/20 px-1.5 text-[11px] font-semibold text-warning tabular-nums">
                    {cleanableCount}
                  </span>
                ) : null}
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[300px] space-y-1.5 p-2.5">
              <div className="px-1.5 pb-1 text-xs font-semibold text-foreground">号池一键清理</div>
              <ConfirmPopover
                tone="danger"
                align="end"
                icon={<Trash2 className="size-3.5" />}
                title={`移除全部 ${uploadLimitedTotal} 个上传限流账号？`}
                description="将删除所有触发 /backend-api/files 429 上传上限的账号并清理其上传缓存，删除后无法恢复。"
                confirmLabel="确认移除"
                cancelLabel="取消"
                pendingLabel="清理中"
                successLabel="已清理"
                errorTitle="清理失败"
                retryLabel="重试"
                disabled={isBusy || uploadLimitedTotal === 0}
                onConfirm={() => handleCleanup("remove_upload_limited")}
                width={280}
                className="w-full justify-between"
              >
                <span>移除全部上传限流</span>
                <span className="font-mono text-xs tabular-nums">{uploadLimitedTotal}</span>
              </ConfirmPopover>
              <ConfirmPopover
                tone="danger"
                align="end"
                icon={<Trash2 className="size-3.5" />}
                title={`移除全部 ${liveSummary.limited} 个限流账号？`}
                description="将删除号池中所有状态为「限流」的账号（含上传限流与额度耗尽账号），删除后无法恢复。"
                confirmLabel="确认移除"
                cancelLabel="取消"
                pendingLabel="清理中"
                successLabel="已清理"
                errorTitle="清理失败"
                retryLabel="重试"
                disabled={isBusy || liveSummary.limited === 0}
                onConfirm={() => handleCleanup("remove_rate_limited")}
                width={280}
                className="w-full justify-between"
              >
                <span>移除全部限流账号</span>
                <span className="font-mono text-xs tabular-nums">{liveSummary.limited}</span>
              </ConfirmPopover>
              <ConfirmPopover
                tone="danger"
                align="end"
                icon={<Trash2 className="size-3.5" />}
                title={`移除全部 ${liveSummary.abnormal} 个异常账号？`}
                description="删除后无法恢复，也无法再对这些账号尝试密码恢复登录。"
                confirmLabel="确认移除"
                cancelLabel="取消"
                pendingLabel="清理中"
                successLabel="已清理"
                errorTitle="清理失败"
                retryLabel="重试"
                disabled={isBusy || liveSummary.abnormal === 0}
                onConfirm={() => handleCleanup("remove_abnormal")}
                width={280}
                className="w-full justify-between"
              >
                <span>移除全部异常账号</span>
                <span className="font-mono text-xs tabular-nums">{liveSummary.abnormal}</span>
              </ConfirmPopover>
              <div className="my-1 border-t border-border" />
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-between font-normal"
                disabled={isBusy || uploadLimitedTotal === 0}
                onClick={() => void handleCleanup("clear_upload_limit")}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Eraser className="size-3.5 text-muted-foreground" />
                  重置全部上传限流冷却
                </span>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">{uploadLimitedTotal}</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-between font-normal"
                disabled={isBusy || uploadCacheTotal === 0}
                onClick={() => void handleCleanup("clear_upload_cache")}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Eraser className="size-3.5 text-muted-foreground" />
                  清空参考图上传缓存
                </span>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">{uploadCacheTotal}</span>
              </Button>
            </PopoverContent>
          </Popover>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm" className="group/models">
                <Box className="size-4 text-muted-foreground" />
                可用模型
                <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-secondary px-1.5 text-[11px] font-semibold tabular-nums">
                  {availableModels.length}
                </span>
                <ChevronDown className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-[state=open]/models:rotate-180" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[min(460px,calc(100vw-32px))] p-2.5">
              <div className="mb-2 flex items-center justify-between px-0.5 text-xs">
                <span className="font-semibold text-foreground">系统可用模型</span>
                <span className="text-muted-foreground">点击复制模型名</span>
              </div>
              {availableModels.length > 0 ? (
                <div className="flex max-h-72 flex-wrap gap-1 overflow-y-auto">
                  {availableModels.map((model) => (
                    <button
                      key={model.id}
                      type="button"
                      className="inline-flex h-6 cursor-pointer items-center rounded-md border border-border px-2 font-mono text-[11.5px] text-foreground/80 transition-colors hover:border-border-strong hover:bg-accent hover:text-foreground"
                      onClick={() => {
                        void navigator.clipboard.writeText(model.id);
                        toast.success("模型名已复制");
                      }}
                      title={`点击复制 ${model.id}`}
                    >
                      {model.id}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="px-0.5 py-2 text-xs text-muted-foreground">
                  {isLoadingModels ? "正在加载模型列表..." : "当前暂无可用模型"}
                </p>
              )}
            </PopoverContent>
          </Popover>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="重新加载列表"
            title="重新加载列表"
            onClick={() => {
              void loadAccounts();
              void loadProxyPool();
            }}
            disabled={isBusy}
          >
            <RefreshCw className={cn("size-4", isLoading ? "animate-spin" : "")} />
          </Button>
          <Button
            variant="outline"
            size="sm"
            title="刷新所有账号信息和额度"
            onClick={() => void handleRefreshAll()}
            disabled={isBusy || serverSummary.total === 0}
          >
            <RefreshCw className={cn("size-4", isRefreshing ? "animate-spin" : "")} />
            全部刷新
          </Button>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="导出全部 Token"
            title="导出全部 Token"
            onClick={() => void handleExportAll()}
            disabled={serverSummary.total === 0}
          >
            <Download className="size-4" />
          </Button>
          <AccountImportDialog
            size="sm"
            disabled={isBusy}
            onImported={() => {
              setSelectedIds([]);
              setPage(1);
              void loadAccounts(true);
            }}
          />
        </div>
      </header>

      <Dialog open={Boolean(editingAccount)} onOpenChange={(open) => (!open ? setEditingAccount(null) : null)}>
        <DialogContent showCloseButton={false} className="max-w-lg">
          <DialogHeader>
            <DialogTitle>编辑账户</DialogTitle>
            <DialogDescription>
              {poolEnabled ? "手动修改账号状态和绑定的代理池代理。" : "手动修改账号状态和专属代理。"}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium text-foreground/80">状态</label>
              <Select value={editStatus} onValueChange={(value) => setEditStatus(value as AccountStatus)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {accountStatusOptions
                    .filter((option) => option.value !== "all")
                    .map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            {poolEnabled ? (
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground/80">绑定代理</label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Select value={editProxyId} onValueChange={setEditProxyId} disabled={poolItems.length === 0}>
                    <SelectTrigger aria-label="绑定代理" className="min-w-0 flex-1">
                      <SelectValue placeholder={poolItems.length === 0 ? "代理池里还没有代理" : "未绑定（首次请求时自动分配）"} />
                    </SelectTrigger>
                    <SelectContent>
                      {editProxyId && !poolItemsById.has(editProxyId) ? (
                        <SelectItem value={editProxyId} disabled>
                          已失效的代理
                        </SelectItem>
                      ) : null}
                      {poolItems.map((item) => (
                        <ProxyPoolOption key={item.id} item={item} />
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    variant="outline"
                    className="sm:w-24"
                    onClick={() => void handleTestAccountProxy()}
                    disabled={isTestingProxy || !poolItemsById.has(editProxyId)}
                  >
                    {isTestingProxy ? <LoaderCircle className="size-4 animate-spin" /> : <Link2 className="size-4" />}
                    测试
                  </Button>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  绑定会一直保留，只有删除代理才会自动改绑；绑定的代理禁用或异常时会临时借用其他代理。
                  <Link href="/proxies" className="ml-1 text-primary underline-offset-4 hover:underline">
                    管理代理池
                  </Link>
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground/80">账号代理</label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    value={editProxy}
                    onChange={(event) => setEditProxy(event.target.value)}
                    placeholder="留空走全局代理，例如 http://127.0.0.1:7890"
                  />
                  <Button
                    variant="outline"
                    className="sm:w-24"
                    onClick={() => void handleTestAccountProxy()}
                    disabled={isTestingProxy}
                  >
                    {isTestingProxy ? <LoaderCircle className="size-4 animate-spin" /> : <Link2 className="size-4" />}
                    测试
                  </Button>
                </div>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => setEditingAccount(null)}
              disabled={isUpdating}
            >
              取消
            </Button>
            <Button
              onClick={() => void handleUpdateAccount()}
              disabled={isUpdating}
            >
              {isUpdating ? <LoaderCircle className="size-4 animate-spin" /> : null}
              保存修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {liveSummary.total > 0 ? (
        <SplitBar
          title="号池状态分布"
          description="悬停分段查看具体账号数与占比，点击图例可隐藏对比"
          segments={poolSegments}
          unit="个账号"
          totalLabel="号池总计"
          locale="zh-CN"
        />
      ) : null}

      <Card className="overflow-hidden">
        <CardContent className="p-0">
          <div className="flex flex-col border-b border-border lg:flex-row lg:items-center lg:justify-between lg:pr-2.5">
            <div role="group" aria-label="按状态筛选" className="flex overflow-x-auto px-1">
              {statusTabs.map((tab) => {
                const active = statusFilter === tab.value;
                return (
                  <button
                    key={tab.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setStatusFilter(tab.value);
                      setPage(1);
                    }}
                    className={cn(
                      "relative inline-flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
                      active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab.value !== "all" ? (
                      <span aria-hidden="true" className={cn("size-1.5 rounded-full", statusDotClass[tab.value])} />
                    ) : null}
                    {tab.label}
                    <AnimatedNumber
                      value={statusCounts[tab.value]}
                      duration={0.6}
                      className="font-semibold text-foreground tabular-nums"
                    />
                    {active ? (
                      <motion.span
                        layoutId="account-status-tab"
                        transition={SPRING_LAYOUT}
                        className="absolute inset-x-2.5 -bottom-px h-0.5 rounded-full bg-foreground"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2.5 lg:p-0">
              {statusFilter === "upload_limited" && (serverStatusCounts.upload_limited ?? 0) > 0 ? (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => void handleCleanup("clear_upload_limit")}
                  >
                    <Eraser className="size-3.5" />
                    重置全部冷却
                  </Button>
                  <ConfirmPopover
                    tone="danger"
                    align="end"
                    icon={<Trash2 className="size-3.5" />}
                    title={`移除全部 ${serverStatusCounts.upload_limited} 个上传限流账号？`}
                    description="删除后无法恢复，将同时清理它们的参考图上传缓存。"
                    confirmLabel="确认移除"
                    cancelLabel="取消"
                    pendingLabel="移除中"
                    successLabel="已移除"
                    errorTitle="移除失败"
                    retryLabel="重试"
                    disabled={isBusy}
                    onConfirm={() => handleCleanup("remove_upload_limited")}
                  >
                    移除全部上传限流
                  </ConfirmPopover>
                </>
              ) : null}
              {statusFilter === "限流" && serverStatusCounts.限流 > 0 ? (
                <ConfirmPopover
                  tone="danger"
                  align="end"
                  icon={<Trash2 className="size-3.5" />}
                  title={`移除全部 ${serverStatusCounts.限流} 个限流账号？`}
                  description="删除所有处于限流状态的账号，删除后无法恢复。"
                  confirmLabel="确认移除"
                  cancelLabel="取消"
                  pendingLabel="移除中"
                  successLabel="已移除"
                  errorTitle="移除失败"
                  retryLabel="重试"
                  disabled={isBusy}
                  onConfirm={() => handleCleanup("remove_rate_limited")}
                >
                  移除全部限流
                </ConfirmPopover>
              ) : null}
              {statusFilter === "异常" && serverStatusCounts.异常 > 0 ? (
                <ConfirmPopover
                  tone="danger"
                  align="end"
                  icon={<Trash2 className="size-3.5" />}
                  title={`移除全部 ${serverStatusCounts.异常} 个异常账号？`}
                  description="删除后无法恢复，也无法再对这些账号尝试密码恢复登录。"
                  confirmLabel="确认移除"
                  cancelLabel="取消"
                  pendingLabel="移除中"
                  successLabel="已移除"
                  errorTitle="移除失败"
                  retryLabel="重试"
                  disabled={isDeleting}
                  onConfirm={handleDeleteAbnormal}
                >
                  移除全部异常
                </ConfirmPopover>
              ) : null}
              <SearchInput
                size="sm"
                value={query}
                onValueChange={(value) => {
                  setQuery(value);
                  setPage(1);
                }}
                placeholder="搜索邮箱"
                className="w-full sm:w-[220px]"
              />
              <Select
                value={typeFilter}
                onValueChange={(value) => {
                  setTypeFilter(value);
                  setPage(1);
                }}
              >
                <SelectTrigger aria-label="账号类型" className="h-8 w-full rounded-lg px-2.5 text-[13px] sm:w-[120px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {accountTypeOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* 批量刷新 / 恢复的进度：只在执行时出现，贴着表格顶部 */}
          {progress.visible ? (
            <div className="relative flex h-8 items-center justify-between gap-3 border-b border-border px-3.5 text-xs">
              <span className="flex min-w-0 items-center gap-2 text-foreground/80">
                {progress.current < progress.total ? (
                  <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
                ) : null}
                <span className="truncate">
                  {progress.message}
                  {progress.email ? <span className="ml-1.5 text-muted-foreground">{progress.email}</span> : null}
                </span>
              </span>
              <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                {progress.current}/{progress.total}
              </span>
              <div className="absolute inset-x-0 bottom-0 h-0.5 bg-primary/15">
                <div
                  className="h-full bg-primary transition-[width] duration-300 ease-out"
                  style={{ width: `${progress.total > 0 ? (progress.current / progress.total) * 100 : 0}%` }}
                />
              </div>
            </div>
          ) : null}

          {currentRows.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1280px] text-left text-[13px] tabular-nums">
                <thead className="text-xs text-muted-foreground">
                  <tr className="border-b border-border [&>th]:h-8 [&>th]:px-2.5 [&>th]:font-medium [&>th]:whitespace-nowrap">
                    <th className="w-10 !pr-0 !pl-3.5">
                      <Checkbox
                        aria-label="全选本页"
                        checked={allCurrentSelected ? true : someCurrentSelected ? "indeterminate" : false}
                        onCheckedChange={(checked) => toggleSelectAll(Boolean(checked))}
                      />
                    </th>
                    <th>账号</th>
                    <th>状态</th>
                    <th>上传 / 原因</th>
                    <th>记忆</th>
                    <th>类型</th>
                    <th className="text-right">额度</th>
                    <th>恢复</th>
                    <th>健康</th>
                    <th className="text-right">在途</th>
                    <th className="text-right">成功</th>
                    <th className="text-right">失败</th>
                    <th>代理</th>
                    <th>创建</th>
                    <th className="w-[116px]">
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {currentRows.map((account) => {
                    const selected = selectedIds.includes(account.access_token);
                    const label = account.email ?? maskToken(account.access_token);
                    const health = getHealthInfo(account);
                    const restore = formatRestoreAt(account.restore_at);
                    const uploadRestore = formatRestoreAt(account.upload_limited_until);
                    const uploadLimited = Boolean(account.upload_limited);
                    const uploadCacheCount = account.upload_cache_count ?? 0;
                    const errorHint =
                      (uploadLimited ? account.upload_limit_reason : null) ||
                      account.last_refresh_error ||
                      account.health_last_error ||
                      "";
                    const inflight = account.image_inflight ?? 0;
                    const isRowRefreshing = refreshingTokens.has(account.access_token);
                    const isRowMemoryUpdating = memoryUpdatingTokens.has(account.access_token);
                    const memoryEnabled = account.memory_enabled;

                    return (
                      <tr
                        key={account.access_token}
                        data-selected={selected || undefined}
                        className="group border-b border-border/70 text-foreground/80 transition-colors last:border-b-0 hover:bg-accent/60 data-[selected]:bg-primary/[0.06] [&>td]:h-8 [&>td]:px-2.5 [&>td]:whitespace-nowrap"
                      >
                        <td className="!pr-0 !pl-3.5">
                          <Checkbox
                            aria-label={`选择 ${label}`}
                            checked={selected}
                            onCheckedChange={(checked) => {
                              setSelectedIds((prev) =>
                                checked
                                  ? Array.from(new Set([...prev, account.access_token]))
                                  : prev.filter((item) => item !== account.access_token),
                              );
                            }}
                          />
                        </td>
                        <td>
                          <div className="flex max-w-[280px] items-center gap-1">
                            <span className="truncate text-foreground" title={account.email ?? undefined}>
                              {label}
                            </span>
                            <span className="shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
                              <CopyButton
                                iconOnly
                                variant="plain"
                                value={account.access_token}
                                label="复制 token"
                                copiedLabel="已复制"
                                errorLabel="失败"
                                className="!size-6 !min-h-6 !min-w-6 !p-0"
                                onCopied={() => toast.success("token 已复制")}
                              />
                            </span>
                          </div>
                        </td>
                        <td>
                          <StatusDot
                            size="sm"
                            status={statusDotPreset[account.status]}
                            label={uploadLimited ? "上传限流" : account.status}
                            pulse={account.status === "正常" && inflight > 0}
                          />
                        </td>
                        <td className="text-xs">
                          <div className="flex max-w-[240px] items-center gap-1.5">
                            {uploadLimited ? (
                              <span
                                className="inline-flex shrink-0 items-center rounded-md bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-warning"
                                title={[
                                  uploadRestore.absolute !== "—" ? `冷却截止：${uploadRestore.absolute}` : null,
                                  errorHint ? `原因：${errorHint}` : null,
                                ]
                                  .filter(Boolean)
                                  .join("\n")}
                              >
                                429{uploadRestore.relative ? ` · ${uploadRestore.relative}` : ""}
                              </span>
                            ) : null}
                            {uploadCacheCount > 0 ? (
                              <span
                                className="inline-flex shrink-0 items-center rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                                title={`内存中已缓存 ${uploadCacheCount} 条参考图上传元数据`}
                              >
                                缓存 {uploadCacheCount}
                              </span>
                            ) : null}
                            {errorHint ? (
                              <span
                                className={cn(
                                  "truncate",
                                  uploadLimited ? "text-warning/90" : "text-muted-foreground",
                                )}
                                title={errorHint}
                              >
                                {errorHint}
                              </span>
                            ) : !uploadLimited && uploadCacheCount === 0 ? (
                              <span className="text-muted-foreground">—</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="text-xs">
                          <button
                            type="button"
                            disabled={isBusy || isRowMemoryUpdating}
                            onClick={() => void handleToggleMemory(memoryEnabled === false, [account.access_token])}
                            title={
                              memoryEnabled === true
                                ? "当前已开启记忆，点击关闭"
                                : memoryEnabled === false
                                  ? "当前已关闭记忆，点击开启"
                                  : "尚未同步记忆状态（点击关闭记忆，或刷新账号同步）"
                            }
                            className={cn(
                              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                              memoryEnabled === true
                                ? "border-success/30 bg-success/12 text-success hover:bg-success/20"
                                : memoryEnabled === false
                                  ? "border-border bg-secondary/70 text-muted-foreground hover:bg-accent hover:text-foreground"
                                  : "border-dashed border-border text-muted-foreground hover:border-border-strong hover:text-foreground",
                            )}
                          >
                            {isRowMemoryUpdating ? (
                              <LoaderCircle className="size-3 animate-spin" />
                            ) : (
                              <Brain className="size-3" />
                            )}
                            {memoryEnabled === true ? "开启" : memoryEnabled === false ? "关闭" : "未知"}
                          </button>
                        </td>
                        <td>
                          {displayAccountType(account)}
                          <span className="text-muted-foreground"> · {displayAccountSource(account)}</span>
                        </td>
                        <td className="text-right font-mono text-xs">
                          {account.quota > 0 ? (
                            <span className="font-semibold text-info">{formatQuota(account)}</span>
                          ) : (
                            <span className="text-muted-foreground">0</span>
                          )}
                        </td>
                        <td className="text-xs">
                          {restore.relative ? (
                            <span title={restore.absolute}>{restore.relative}</span>
                          ) : (
                            <span className="text-muted-foreground">{restore.absolute}</span>
                          )}
                        </td>
                        <td>
                          <span className={cn("inline-flex items-center gap-1.5 text-xs", health.colorClass)} title={health.tooltip}>
                            <span className="font-semibold">{health.score}</span>
                            {health.label}
                            {health.cooldownLeft > 0 ? ` ${Math.ceil(health.cooldownLeft / 60)}m` : ""}
                          </span>
                        </td>
                        <td className="text-right font-mono text-xs">
                          <span
                            className={inflight > 0 ? "font-semibold text-warning" : "text-muted-foreground"}
                            title={
                              inflight > 0
                                ? "当前正在生成的图片数。号池空闲时此值持续 > 0，说明并发槽位泄漏、该账号已被静默排除出调度"
                                : "当前无在途生图任务"
                            }
                          >
                            {inflight}
                          </span>
                        </td>
                        <td className="text-right font-mono text-xs">{account.success}</td>
                        <td className="text-right font-mono text-xs text-muted-foreground">{account.fail}</td>
                        <td className="text-xs">
                          <AccountProxyCell account={account} poolEnabled={poolEnabled} poolItemsById={poolItemsById} />
                        </td>
                        <td className="text-xs text-muted-foreground">
                          {formatCreatedAt((account as Account & { created_at?: string | null }).created_at)}
                        </td>
                        <td>
                          <div
                            className={cn(
                              "flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100",
                              isRowRefreshing ? "opacity-100" : "",
                            )}
                          >
                            {uploadLimited || uploadCacheCount > 0 ? (
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                className="size-7 rounded-md text-warning hover:text-warning"
                                aria-label={`清理 ${label} 上传冷却与缓存`}
                                title="清除上传限流冷却与内存上传缓存"
                                onClick={() => void handleCleanup("clear_upload_limit", [account.access_token])}
                                disabled={isBusy}
                              >
                                <Eraser className="size-3.5" />
                              </Button>
                            ) : null}
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-7 rounded-md text-muted-foreground"
                              aria-label={`编辑 ${label}`}
                              title="编辑状态和代理"
                              onClick={() => openEditDialog(account)}
                              disabled={isUpdating}
                            >
                              <Pencil className="size-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-7 rounded-md text-muted-foreground"
                              aria-label={`刷新 ${label}`}
                              title="刷新信息和额度"
                              onClick={() => void handleRefreshAccounts([account.access_token])}
                              disabled={isRefreshing || isRowRefreshing}
                            >
                              <RefreshCw className={cn("size-3.5", isRefreshing || isRowRefreshing ? "animate-spin" : "")} />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-7 rounded-md text-destructive hover:text-destructive"
                              aria-label={`删除 ${label}`}
                              title="删除"
                              onClick={() => void handleDeleteTokens([account.access_token])}
                              disabled={isDeleting}
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : isLoading ? (
            <EmptyState
              icon={<LoaderCircle className="animate-spin" />}
              title="正在加载账户"
              description="从后端同步账号列表和状态。"
            />
          ) : serverSummary.total === 0 ? (
            <EmptyState icon={<Search />} title="号池里还没有账号" description="点击右上角「导入」添加账号。" />
          ) : (
            <EmptyState icon={<Search />} title="没有匹配的账户" description="调整筛选条件或搜索关键字后重试。" />
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3.5 py-2 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {total === 0
                ? "共 0 条"
                : `${startIndex + 1}–${Math.min(startIndex + Number(pageSize), total)} 条，共 ${total} 条`}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={pageSize}
                onValueChange={(value) => {
                  setPageSize(value);
                  setPage(1);
                }}
              >
                <SelectTrigger aria-label="每页条数" className="h-8 w-[92px] rounded-md px-2 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="10">10 / 页</SelectItem>
                  <SelectItem value="20">20 / 页</SelectItem>
                  <SelectItem value="50">50 / 页</SelectItem>
                  <SelectItem value="100">100 / 页</SelectItem>
                </SelectContent>
              </Select>
              <Pagination page={safePage} pageCount={pageCount} onPageChange={setPage} label="账号分页" />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* 批量操作：Arc Pro SelectionToolbar，勾选后浮在内容区底部 */}
      <div className="pointer-events-none sticky bottom-4 z-30 flex justify-center empty:hidden">
        <div className="pointer-events-auto max-w-full">
          <SelectionToolbar
            count={selectedTokens.length}
            prefix="已选 "
            suffix=" 个账号"
            clearLabel="取消选择"
            ariaLabel="账号批量操作"
            onClear={() => setSelectedIds([])}
            actions={[
              {
                label: "刷新额度",
                icon: <RefreshCw className="size-3.5" />,
                loading: isRefreshing,
                disabled: isRefreshing,
                onClick: () => void handleRefreshAccounts(selectedTokens),
              },
              {
                label: "尝试恢复",
                icon: <LogIn className="size-3.5" />,
                loading: isRelogining,
                disabled: isRelogining,
                title: "尝试密码登录恢复选中的异常账号",
                onClick: () => void handleReLogin(selectedTokens),
              },
              {
                label: "重置健康",
                icon: <HeartPulse className="size-3.5" />,
                loading: isResettingHealth,
                disabled: isResettingHealth,
                title: "清除选中账号的健康分/熔断状态，立即重新参与图片调度",
                onClick: () => void handleResetHealth(selectedTokens),
              },
              {
                label: "关闭记忆",
                icon: <Brain className="size-3.5" />,
                loading: isUpdatingMemory,
                disabled: isUpdatingMemory,
                title: "批量关闭选中账号的 ChatGPT 记忆功能（m3m=false）",
                onClick: () => void handleToggleMemory(false, selectedTokens),
              },
              {
                label: "开启记忆",
                icon: <Brain className="size-3.5" />,
                loading: isUpdatingMemory,
                disabled: isUpdatingMemory,
                title: "批量开启选中账号的 ChatGPT 记忆功能（m3m=true）",
                onClick: () => void handleToggleMemory(true, selectedTokens),
              },
              {
                label: "清理冷却/缓存",
                icon: <Eraser className="size-3.5" />,
                loading: isCleaning,
                disabled: isCleaning,
                title: "清除选中账号的上传限流冷却标记、健康熔断与参考图上传缓存",
                onClick: () => void handleCleanup("clear_upload_limit", selectedTokens),
              },
              {
                label: "清理上传限流",
                icon: <Sparkles className="size-3.5" />,
                destructive: true,
                loading: isCleaning,
                disabled: isCleaning,
                title: "仅移除选中账号中处于上传限流状态的账号",
                onClick: () => void handleCleanup("remove_upload_limited", selectedTokens),
              },
              {
                label: "删除",
                icon: <Trash2 className="size-3.5" />,
                destructive: true,
                loading: isDeleting,
                disabled: isDeleting,
                onClick: () => void handleDeleteTokens(selectedTokens),
              },
            ]}
          />
        </div>
      </div>
    </PageEnter>
  );
}

export default function AccountsPage() {
  const { isCheckingAuth, session } = useAuthGuard(["admin"]);

  if (isCheckingAuth || !session || session.role !== "admin") {
    return <PageLoader />;
  }

  return <AccountsPageContent />;
}
