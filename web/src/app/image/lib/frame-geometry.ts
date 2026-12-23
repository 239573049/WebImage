export type Box = { width: number; height: number };

/** 在容器里按宽高比放下最大的矩形 */
export function fitBox(aspect: number, container: Box): Box {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  if (container.width <= 0 || container.height <= 0) {
    return { width: 0, height: 0 };
  }
  const width = Math.min(container.width, container.height * safeAspect);
  return { width: Math.floor(width), height: Math.floor(width / safeAspect) };
}

export type GridFit = Box & { columns: number; scrolls: boolean };

/**
 * 整版总览：选出让每张图最大的列数。
 * 张数太多、单张会小于 minWidth 时改为按 minWidth 排布并允许滚动。
 */
export function fitGrid(count: number, aspect: number, container: Box, gap: number, minWidth: number): GridFit {
  let best: GridFit = { columns: 1, width: 0, height: 0, scrolls: false };
  for (let columns = 1; columns <= count; columns += 1) {
    const rows = Math.ceil(count / columns);
    const tile = fitBox(aspect, {
      width: (container.width - gap * (columns - 1)) / columns,
      height: (container.height - gap * (rows - 1)) / rows,
    });
    if (tile.width > best.width) {
      best = { columns, ...tile, scrolls: false };
    }
  }
  if (best.width >= Math.min(minWidth, container.width)) {
    return best;
  }
  const columns = Math.max(1, Math.floor((container.width + gap) / (minWidth + gap)));
  const width = Math.max(0, Math.floor((container.width - gap * (columns - 1)) / columns));
  return { columns, width, height: Math.floor(width / (aspect > 0 ? aspect : 1)), scrolls: true };
}
