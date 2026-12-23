import { cn } from "@/lib/utils";

/** 按真实比例画出的小画框，用来直观表示画幅 */
export function RatioGlyph({ aspect, size = 20, dashed, className }: { aspect: number; size?: number; dashed?: boolean; className?: string }) {
  const width = aspect >= 1 ? size : size * aspect;
  const height = aspect >= 1 ? size / aspect : size;
  return (
    <span aria-hidden="true" className="grid shrink-0 place-items-center" style={{ width: size, height: size }}>
      <span
        className={cn("block rounded-[3px] border-[1.5px] border-current", dashed && "border-dashed", className)}
        style={{ width, height }}
      />
    </span>
  );
}
