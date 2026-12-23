"use client";
import { Button } from "../button/button";

import type { ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Cancel01Icon as X } from "@hugeicons/core-free-icons";
import { Icon } from "../lib/icons";
import { morphFade, motionTokensV2 as motionTokens } from "../lib/motion-tokens";
import styles from "./selection-toolbar.module.css";

export type SelectionAction = {
  label: string;
  icon?: ReactNode;
  onClick: () => void;
  destructive?: boolean;
  disabled?: boolean;
  loading?: boolean;
  title?: string;
};

/** Both plural forms share the same space so the actions stay under the pointer. */
function SelectionCount({
  count,
  noun,
  prefix,
  suffix,
  reduced,
}: {
  count: number;
  noun: string;
  prefix?: string;
  suffix?: string;
  reduced: boolean;
}) {
  const localized = suffix !== undefined || prefix !== undefined;
  const displaySuffix = localized ? (suffix ?? "") : ` ${noun}${count === 1 ? "" : "s"} selected`;
  const reserveSuffix = localized ? (suffix ?? "") : ` ${noun}s selected`;
  return <span className={styles.countRow} aria-hidden="true">
    {prefix ? <span>{prefix}</span> : null}
    <motion.span className={styles.countNumber} initial={false} animate={{ width: `${String(count).length}ch` }}
      transition={reduced ? { duration: 0 } : motionTokens.spring.resize}>
      <AnimatePresence initial={false}>
        <motion.span key={count} {...morphFade(reduced)}>{count}</motion.span>
      </AnimatePresence>
    </motion.span>
    <span className={styles.words}>
      <span className={styles.reserve}>{reserveSuffix}</span>
      <AnimatePresence initial={false}>
        <motion.span key={localized ? "custom" : count === 1 ? "one" : "many"} {...morphFade(reduced)}>{displaySuffix}</motion.span>
      </AnimatePresence>
    </span>
  </span>;
}

export function SelectionToolbar({
  count,
  actions,
  onClear,
  noun = "item",
  prefix,
  suffix,
  clearLabel = "Clear selection",
  ariaLabel = "Selection actions",
}: {
  count: number;
  actions: SelectionAction[];
  onClear: () => void;
  noun?: string;
  prefix?: string;
  suffix?: string;
  clearLabel?: string;
  ariaLabel?: string;
}) {
  const reduced = useReducedMotion() ?? false;
  const srText = suffix !== undefined || prefix !== undefined
    ? `${prefix ?? ""}${count}${suffix ?? ""}`
    : `${count} ${noun}${count === 1 ? "" : "s"} selected`;
  return <AnimatePresence initial={false}>
    {count > 0 && <motion.div key="selection-toolbar" className={styles.bar} role="toolbar" aria-label={ariaLabel}
      {...morphFade(reduced)}>
      <span className={styles.count}>
        <SelectionCount count={count} noun={noun} prefix={prefix} suffix={suffix} reduced={reduced} />
        <span className={styles.srOnly} aria-live="polite">{srText}</span>
      </span>
      {actions.length > 0 && <><span className={styles.divider} aria-hidden="true" /><div className={styles.actions}>{actions.map(action => <Button variant="ghost" size="sm" type="button" key={action.label} title={action.title} disabled={action.disabled} loading={action.loading} className={action.destructive ? styles.destructive : ""} onClick={action.onClick}>{action.icon && <span className={styles.actionIcon} aria-hidden="true">{action.icon}</span>}{action.label}</Button>)}</div></>}
      <Button iconOnly variant="ghost" size="sm" type="button" className={styles.clear} aria-label={clearLabel} title={clearLabel} onClick={onClear}><Icon icon={X} /></Button>
    </motion.div>}
  </AnimatePresence>;
}
