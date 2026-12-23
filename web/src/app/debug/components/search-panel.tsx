"use client";

import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";

import { CopyButton } from "@/components/arc/copy-button/copy-button";
import { MorphLoader } from "@/components/arc/morph-loader/morph-loader";
import { SourceCards, type SourceCardsSource } from "@/components/arc/source-cards/source-cards";
import { TextShimmer } from "@/components/arc/text-shimmer/text-shimmer";
import { httpRequest } from "@/lib/request";
import { cn } from "@/lib/utils";

import type { SearchResult } from "./types";

const normalizeMarkdown = (text: string) =>
  text
    .replace(/\ue200url\ue202([^\ue202\ue201]*)\ue202([^\ue201]*)\ue201/g, "[$1]($2)")
    .replace(/\ue200cite\ue202[^\ue201]*\ue201/g, "")
    .replace(/\ue200[^\ue201]*\ue201/g, "")
    .replace(/\ue200[^\ue201]*$/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const cleanUrl = (url: string) => url.replace(/[\ue200-\ue202].*$/g, "").trim();

function MarkdownResult({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ className, ...props }) => <a className={cn("font-medium text-primary underline underline-offset-4 decoration-primary/40 hover:text-primary/80", className)} target="_blank" rel="noreferrer" {...props} />,
        h1: ({ className, ...props }) => <h1 className={cn("mt-8 mb-4 text-2xl font-semibold tracking-tight text-foreground first:mt-0", className)} {...props} />,
        h2: ({ className, ...props }) => <h2 className={cn("mt-8 mb-4 border-b border-border pb-2 text-xl font-semibold tracking-tight text-foreground first:mt-0", className)} {...props} />,
        h3: ({ className, ...props }) => <h3 className={cn("mt-6 mb-3 text-lg font-semibold text-foreground", className)} {...props} />,
        p: ({ className, ...props }) => <p className={cn("my-4 leading-7 text-foreground/85", className)} {...props} />,
        ul: ({ className, ...props }) => <ul className={cn("my-4 list-disc space-y-2 pl-6 leading-7 text-foreground/85", className)} {...props} />,
        ol: ({ className, ...props }) => <ol className={cn("my-4 list-decimal space-y-2 pl-6 leading-7 text-foreground/85", className)} {...props} />,
        blockquote: ({ className, ...props }) => <blockquote className={cn("my-5 rounded-r-xl border-l-4 border-primary/40 bg-muted/60 py-3 pr-4 pl-5 text-foreground/85", className)} {...props} />,
        code: ({ className, ...props }) => <code className={cn("rounded bg-muted px-1.5 py-0.5 font-mono text-[0.9em] text-foreground", className)} {...props} />,
        pre: ({ className, ...props }) => <pre className={cn("my-5 overflow-x-auto rounded-xl border border-border bg-[#0c0e13] p-4 text-sm text-white/90", className)} {...props} />,
        table: ({ className, ...props }) => <div className="my-5 overflow-x-auto rounded-xl border border-border"><table className={cn("w-full border-collapse text-sm", className)} {...props} /></div>,
        th: ({ className, ...props }) => <th className={cn("border-b border-border bg-muted px-3 py-2 text-left font-semibold", className)} {...props} />,
        td: ({ className, ...props }) => <td className={cn("border-b border-border px-3 py-2 align-top", className)} {...props} />,
      }}
    >
      {content}
    </ReactMarkdown>
  );
}

export function SearchPanel() {
  const [prompt, setPrompt] = useState("帮我搜索 chatgpt2api 相关项目");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const searched = loading || !!result || !!error;

  const mappedSources = useMemo<SourceCardsSource[]>(
    () =>
      (result?.sources ?? [])
        .map((source, index) => {
          const url = cleanUrl(source.url || "");
          if (!url) return null;
          return {
            id: `${url}-${index}`,
            title: source.title || url,
            url,
            snippet: source.snippet,
          } satisfies SourceCardsSource;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null),
    [result?.sources],
  );

  const normalizedAnswer = useMemo(() => normalizeMarkdown(result?.answer || ""), [result?.answer]);

  useEffect(() => {
    if (!loading || !startedAt) return;
    const timer = window.setInterval(() => setElapsedMs(Date.now() - startedAt), 100);
    return () => window.clearInterval(timer);
  }, [loading, startedAt]);

  const runSearch = async () => {
    const value = prompt.trim();
    if (!value || loading) return;
    const start = Date.now();
    setStartedAt(start);
    setElapsedMs(0);
    setLoading(true);
    setError("");
    setResult(null);
    try {
      setResult(await httpRequest<SearchResult>("/v1/search", { method: "POST", body: { prompt: value } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setElapsedMs(Date.now() - start);
      setLoading(false);
    }
  };

  return (
    <section className={cn("mx-auto flex h-full min-h-0 w-full max-w-6xl flex-col overflow-y-auto px-4 transition-colors", searched ? "py-5" : "justify-center")}>
      <div className={cn("mx-auto w-full max-w-3xl", searched && "sticky top-3 z-10")}>
        {!searched ? (
          <p className="mb-5 text-center text-sm text-muted-foreground">利用ChatGPT先进的网页搜索功能进行搜索</p>
        ) : null}
        <form
          className={cn("mx-auto flex w-full items-center gap-3 rounded-full border border-input bg-field transition-colors focus-within:border-primary/70 focus-within:ring-4 focus-within:ring-primary/20", searched ? "px-4 py-2" : "px-5 py-3")}
          onSubmit={(event) => {
            event.preventDefault();
            void runSearch();
          }}
        >
          <img src="/openai.svg" alt="" aria-hidden="true" className="size-5 shrink-0 opacity-80 dark:invert" />
          <input
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="搜索网页"
            className={cn("min-w-0 flex-1 bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground/70", searched ? "h-8" : "h-10")}
          />
          <button type="submit" disabled={loading || !prompt.trim()} className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:text-muted-foreground/60">
            {loading ? <MorphLoader variant="ring" size={16} tone={false} decorative /> : <Search className="size-4" />}
          </button>
        </form>
      </div>

      {searched ? <div className="mx-auto w-full max-w-4xl flex-1 space-y-5 pt-6 pb-12">
        {loading ? (
          <div className="surface flex items-center justify-between gap-3 rounded-2xl px-4 py-3 text-sm text-foreground/80">
            <span className="flex items-center gap-2.5">
              <MorphLoader variant="dots" size={18} tone={false} decorative />
              <TextShimmer active>正在联网检索并整理答案…</TextShimmer>
            </span>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">{(elapsedMs / 1000).toFixed(1)}s</span>
          </div>
        ) : null}

        {error ? <div className="rounded-2xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</div> : null}

        {result ? (
          <SourceCards
            sources={mappedSources}
            status="done"
            query={prompt}
            duration={elapsedMs}
            max={4}
            label="引用来源"
          >
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full border border-border bg-muted px-2.5 py-0.5">{result.status || "done"}</span>
                  <span className="rounded-full border border-border bg-muted px-2.5 py-0.5 tabular-nums">{(elapsedMs / 1000).toFixed(2)}s</span>
                  <span className="rounded-full border border-border bg-muted px-2.5 py-0.5 tabular-nums">{mappedSources.length} 个来源</span>
                </div>
                {normalizedAnswer ? (
                  <CopyButton
                    value={normalizedAnswer}
                    label="复制回答"
                    copiedLabel="已复制"
                    errorLabel="失败"
                    onCopied={() => toast.success("搜索回答已复制")}
                  />
                ) : null}
              </div>
              <div className="text-[15px]">
                <MarkdownResult content={normalizedAnswer} />
              </div>
            </div>
          </SourceCards>
        ) : null}
      </div> : null}
    </section>
  );
}
