import { useEffect, useState, type ReactNode } from 'react';
import { motion, useIsPresent, useReducedMotion } from 'motion/react';
import { EASE_OUT_EXPO } from './PrismMotion';

const PAGE_EXIT_MS = 240;

export function ScreenTransition({ name, children }: { name: string; children: ReactNode }) {
  const present = useIsPresent();
  const reduced = useReducedMotion();

  return (
    <motion.div
      data-app-screen={name}
      data-screen-state={present ? 'active' : 'leaving'}
      inert={!present}
      aria-hidden={!present || undefined}
      className="app-screen"
      initial={reduced ? false : { opacity: 1, y: 26 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduced ? 0 : 0.42, ease: EASE_OUT_EXPO }}
      exit={{
        opacity: reduced ? 1 : 0,
        y: reduced ? 0 : -14,
        transition: { duration: reduced ? 0 : 0.28, ease: [0.4, 0, 0.6, 1] }
      }}
    >
      {children}
    </motion.div>
  );
}

interface WorkspacePanelProps {
  name: string;
  active: boolean;
  children: (visible: boolean) => ReactNode;
}

export function WorkspacePanel({ name, active, children }: WorkspacePanelProps) {
  const reduced = useReducedMotion();
  const [wasActive, setWasActive] = useState(active);

  useEffect(() => {
    if (active || reduced) {
      setWasActive(active);
      return;
    }
    if (!wasActive) return;
    const timer = window.setTimeout(() => setWasActive(false), PAGE_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [active, reduced, wasActive]);

  const leaving = Boolean(!active && wasActive && !reduced);

  return (
    <div
      className="workspace-panel"
      data-workspace-panel={name}
      data-panel-state={active ? 'active' : leaving ? 'leaving' : 'hidden'}
      inert={!active}
      aria-hidden={!active || undefined}
    >
      {children(active || leaving)}
    </div>
  );
}
