import React from 'react';
import { Sparkles } from 'lucide-react';

interface AiBadgeProps {
  /** Custom text inside the badge; defaults to "AI" */
  label?: string;
  /** Compact xs for inline buttons/menus, sm for headers & pipeline rows */
  size?: 'xs' | 'sm';
  /** 'ai' (violet + sparkles) or 'local' (emerald, 0 AI tokens) */
  variant?: 'ai' | 'local';
  /** Hide the sparkles icon when extra compact space is needed */
  hideIcon?: boolean;
  title?: string;
  className?: string;
}

/**
 * Unified zero-border badge indicating that a pipeline stage, provider, menu tool,
 * or action invokes an AI model (Claude / Codex CLI) and may consume AI quota/tokens.
 */
export const AiBadge: React.FC<AiBadgeProps> = ({
  label = 'AI',
  size = 'xs',
  variant = 'ai',
  hideIcon = false,
  title,
  className = ''
}) => {
  const toneClass =
    variant === 'local'
      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
      : 'bg-violet-500/14 text-violet-700 dark:text-violet-300';
  const sizeClass =
    size === 'sm'
      ? 'gap-1 px-2 py-0.5 text-[10px] leading-[15px]'
      : 'gap-0.5 px-1.5 py-0 text-[9.5px] leading-[16px]';
  const iconClass = size === 'sm' ? 'h-2.5 w-2.5 shrink-0' : 'h-2.5 w-2.5 shrink-0';

  return (
    <span
      title={
        title ??
        (variant === 'local'
          ? 'Chạy 100% cục bộ — không gọi AI, không tốn token'
          : 'Tính năng có gọi AI (Claude / Codex) và sử dụng quota AI của bạn')
      }
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full font-mono font-semibold tracking-wide ${toneClass} ${sizeClass} ${className}`}
    >
      {variant === 'ai' && !hideIcon && <Sparkles className={iconClass} />}
      <span>{label}</span>
    </span>
  );
};
