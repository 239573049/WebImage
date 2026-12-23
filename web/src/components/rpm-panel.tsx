"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { BarChart, type BarChartDatum } from "@/components/arc/bar-chart/bar-chart";
import { MetricCard } from "@/components/arc/metric-card/metric-card";
import { SplitBar, type SplitSegment } from "@/components/arc/split-bar/split-bar";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { fetchAiMetrics, type AiMetrics } from "@/lib/api";
import { cn } from "@/lib/utils";

const REFRESH_INTERVAL = 10_000;
const TREND_MINUTES = 30;

export function RpmPanel() {
  const [metrics, setMetrics] = useState<AiMetrics | null>(null);
  const [error, setError] = useState("");
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let active = true;

    const load = async () => {
      try {
        const data = await fetchAiMetrics({ trend_minutes: TREND_MINUTES });
        if (!active) return;
        setMetrics(data);
        setError("");
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : "加载调用统计失败");
      }
    };

    const stop = () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };

    const start = () => {
      stop();
      void load();
      timerRef.current = setInterval(() => void load(), REFRESH_INTERVAL);
    };

    // 页面切到后台时停止轮询，避免无谓请求把 RPM 数据窗口空转
    const handleVisibility = () => (document.visibilityState === "visible" ? start() : stop());

    start();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      active = false;
      stop();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  const trend = useMemo(() => metrics?.trend ?? [], [metrics?.trend]);
  const trendPeak = Math.max(0, ...trend.map((point) => point.count));
  const endpointPeak = Math.max(1, ...(metrics?.by_endpoint.map((item) => item.count) ?? []));

  const chartData = useMemo<BarChartDatum[]>(() => {
    const labelIndexes = new Set([0, Math.floor((trend.length - 1) / 2), trend.length - 1]);
    return trend.map((point, index) => ({
      key: String(point.timestamp),
      label: point.minute,
      axisLabel: labelIndexes.has(index) ? point.minute : undefined,
      value: point.count,
    }));
  }, [trend]);

  const endpointSegments = useMemo<SplitSegment[]>(() => {
    const items = metrics?.by_endpoint ?? [];
    if (items.length <= 1) return [];
    const sorted = [...items].sort((a, b) => b.count - a.count);
    const top = sorted.slice(0, 4).map((item) => ({
      id: item.endpoint,
      label: item.endpoint.replace(/^\/v1\//, ""),
      value: item.count,
    }));
    const restCount = sorted.slice(4).reduce((sum, item) => sum + item.count, 0);
    if (restCount > 0) {
      top.push({ id: "__other__", label: "其他接口", value: restCount });
    }
    return top;
  }, [metrics?.by_endpoint]);

  const successRate =
    metrics && metrics.requests > 0 ? `+${((metrics.success / metrics.requests) * 100).toFixed(1)}%` : undefined;
  const failRate =
    metrics && metrics.requests > 0 && metrics.failed > 0
      ? `-${((metrics.failed / metrics.requests) * 100).toFixed(1)}%`
      : undefined;
  const avgSeconds = metrics ? Math.round((metrics.avg_duration_ms / 1000) * 100) / 100 : 0;

  return (
    <section className="space-y-3">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard
          label="RPM"
          value={metrics ? metrics.rpm : 0}
          context={metrics ? `最近 ${metrics.window_seconds} 秒 ${metrics.requests} 次调用` : "正在加载实时指标"}
          change={metrics && trendPeak > 0 ? `峰值 ${trendPeak}` : undefined}
        />
        <MetricCard
          label="成功调用"
          value={metrics ? metrics.success : 0}
          context={metrics ? `累计 ${metrics.total_requests} 次请求` : "正在加载"}
          change={successRate}
        />
        <MetricCard
          label="失败调用"
          value={metrics ? metrics.failed : 0}
          context={metrics?.server_time ? `更新于 ${metrics.server_time}` : "当前统计窗口"}
          change={failRate}
        />
        <MetricCard
          label="平均耗时"
          value={avgSeconds}
          suffix=" s"
          context={`每 ${REFRESH_INTERVAL / 1000} 秒自动刷新`}
        />
      </div>

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)]">
        <div className={cn("min-w-0 transition-opacity", !metrics && "opacity-60")}>
          {chartData.length > 0 ? (
            <BarChart
              data={chartData}
              label="每分钟调用次数"
              period={`最近 ${TREND_MINUTES} 分钟 · 峰值 ${trendPeak} 次/分`}
              unit="次"
              averageLabel="分钟均值"
              valueLabel="当分钟调用"
              categoryLabel="时间"
              showAverage
              height={196}
            />
          ) : (
            <Card className="h-full min-w-0">
              <CardHeader>
                <CardTitle>调用趋势</CardTitle>
                <CardDescription>最近 {TREND_MINUTES} 分钟每分钟的调用次数</CardDescription>
              </CardHeader>
              <CardContent className="flex h-48 items-center justify-center text-sm text-muted-foreground">
                {metrics ? "暂无趋势数据" : "加载趋势数据中…"}
              </CardContent>
            </Card>
          )}
        </div>

        <Card className="min-w-0">
          <CardHeader className="flex-row items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <CardTitle>按接口统计</CardTitle>
              <CardDescription>当前统计窗口内各接口的调用量与占比</CardDescription>
            </div>
            <CardAction>
              <span className="rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground tabular-nums">
                {metrics?.by_endpoint.length ?? 0} 个
              </span>
            </CardAction>
          </CardHeader>
          <CardContent className="max-h-[340px] space-y-4 overflow-y-auto">
            {error ? <div className="rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div> : null}
            {!error && metrics && metrics.by_endpoint.length === 0 ? (
              <div className="py-6 text-center text-sm text-muted-foreground">当前窗口内没有 AI 接口调用</div>
            ) : null}
            {endpointSegments.length > 0 ? (
              <SplitBar
                segments={endpointSegments}
                unit="次"
                totalLabel="接口分布"
                locale="zh-CN"
                className="!border-0 !bg-transparent !p-0 !shadow-none"
              />
            ) : null}
            <div className="space-y-3.5">
              {metrics?.by_endpoint.map((item) => (
                <div key={item.endpoint} className="space-y-1.5">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate font-mono text-[13px] text-foreground" title={item.endpoint}>
                      {item.endpoint}
                    </span>
                    <span className="shrink-0 text-[13px] font-medium text-foreground tabular-nums">{item.count} 次</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-primary/12">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${(item.count / endpointPeak) * 100}%` }} />
                  </div>
                  <div className="text-xs text-muted-foreground tabular-nums">
                    失败 {item.failed} · 平均 {(item.avg_duration_ms / 1000).toFixed(2)} s
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
