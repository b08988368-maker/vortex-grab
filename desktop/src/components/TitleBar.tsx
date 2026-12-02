import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Minus, Square, Layers, X } from 'lucide-react';

interface TitleBarProps {
  version?: string;
  port?: number;
}

function Emblem() {
  return (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.6" stroke="#FAFAFA" strokeOpacity="0.9" strokeWidth="1.2" />
      <path
        d="M8 4.2c2.1 0 3.8 1.7 3.8 3.8S10.1 11.8 8 11.8 4.2 10.1 4.2 8 5.9 4.2 8 4.2Z"
        stroke="#FAFAFA"
        strokeOpacity="0.45"
        strokeWidth="1.1"
      />
      <circle cx="8" cy="8" r="1.7" fill="#EF233C" style={{ filter: 'drop-shadow(0 0 7px rgba(239,35,60,0.85))' }} />
    </svg>
  );
}

export default function TitleBar({ version = '1.0.0', port = 49152 }: TitleBarProps) {
  const [maximized, setMaximized] = useState(false);
  const api = window.vortexDesktop;

  useEffect(() => {
    void api?.isMaximized?.().then((v) => {
      if (v) setMaximized(true);
    });
    const unsubscribe = api?.onMaximizedChange?.((value) => setMaximized(value));
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [api]);

  const minimize = () => {
    if (api?.minimizeWindow) api.minimizeWindow();
    else void api?.minimize?.();
  };

  const toggleMaximize = () => {
    if (api?.toggleMaximizeWindow) api.toggleMaximizeWindow();
    else void api?.maximize?.().then((v) => setMaximized(Boolean(v)));
  };

  const close = () => {
    if (api?.closeWindowToTray) api.closeWindowToTray();
    else void api?.closeWindow?.();
  };

  return (
    <header className="amg-carbon-bar app-drag relative z-20 flex h-10 shrink-0 select-none items-center border-b border-line bg-canvas/85 pl-3 backdrop-blur">
      <Emblem />
      <span className="ml-2 text-[13px] font-semibold tracking-tight text-ink">VortexGrab</span>
      <span className="ml-2 inline-flex items-center gap-1 rounded border border-accent/35 bg-accent/10 px-[5px] py-px text-[9px] font-extrabold leading-[14px] tracking-[0.14em] text-[#FF8A97]">
        AMG
      </span>
      <span className="mono ml-2 inline-flex items-center gap-1 rounded border border-line px-[5px] py-px text-[10px] leading-[14px] text-muted">
        <span className="status-dot bg-ok shadow-[0_0_6px_rgba(16,185,129,0.8)]" />
        v{version} · {port}
      </span>

      <div className="flex-1" />

      <div className="app-no-drag flex h-full items-stretch">
        <motion.button
          type="button"
          onClick={minimize}
          whileHover={{ scale: 1.08, backgroundColor: 'rgba(255,255,255,0.06)' }}
          whileTap={{ scale: 0.92 }}
          transition={{ duration: 0.1 }}
          className="flex w-[42px] items-center justify-center text-sub hover:text-ink"
          title="Minimize"
          aria-label="Minimize"
        >
          <Minus className="h-[13px] w-[13px]" strokeWidth={1.8} />
        </motion.button>
        <motion.button
          type="button"
          onClick={toggleMaximize}
          whileHover={{ scale: 1.08, backgroundColor: 'rgba(255,255,255,0.06)' }}
          whileTap={{ scale: 0.92 }}
          transition={{ duration: 0.1 }}
          className="flex w-[42px] items-center justify-center text-sub hover:text-ink"
          title={maximized ? 'Restore' : 'Maximize'}
          aria-label={maximized ? 'Restore' : 'Maximize'}
        >
          {maximized ? <Layers className="h-[12px] w-[12px]" strokeWidth={1.8} /> : <Square className="h-[11px] w-[11px]" strokeWidth={1.6} />}
        </motion.button>
        <motion.button
          type="button"
          onClick={close}
          whileHover={{ scale: 1.08, backgroundColor: '#EF233C' }}
          whileTap={{ scale: 0.92 }}
          transition={{ duration: 0.1 }}
          className="flex w-[46px] items-center justify-center text-sub hover:text-white"
          title="Close to tray"
          aria-label="Close"
        >
          <X className="h-[14px] w-[14px]" strokeWidth={1.8} />
        </motion.button>
      </div>
    </header>
  );
}
