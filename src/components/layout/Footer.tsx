import './css/Footer.css';
import { useImageExportStore } from "@/stores/ImageExportStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";
import { useShallow } from "zustand/shallow";

const Footer = () => {
  const { previewExtent } = useImageExportStore(useShallow(s => ({ previewExtent: s.previewExtent })));
  const zh = useLanguageStore(s => s.language === 'zh');
  const setShowCommandPalette = usePlotStore(s => s.setShowCommandPalette);
  const setShowShortcutsModal = usePlotStore(s => s.setShowShortcutsModal);

  return (
    <div
      className="footer"
      style={{ visibility: previewExtent ? 'hidden' : 'visible' }}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground font-medium tracking-wide">
        <span>Pelagic</span>
        <span className="opacity-60 font-mono text-[11px]">v{process.env.NEXT_PUBLIC_APP_VERSION || '0.13.0'}</span>
        <span className="h-3 w-px bg-border/60 mx-0.5 hidden sm:inline-block" />
        <button
          type="button"
          onClick={() => setShowCommandPalette(true)}
          title={zh ? '打开命令面板（Ctrl+K）' : 'Open Command Palette (Ctrl+K)'}
          className="hidden sm:inline-flex items-center gap-1 h-5 px-2 rounded-full border border-border/60 bg-background/40 hover:bg-accent/80 hover:text-foreground text-[10.5px] text-muted-foreground cursor-pointer transition-colors"
        >
          <span>{zh ? '命令' : 'Commands'}</span>
          <kbd className="font-mono text-[9.5px] opacity-80">Ctrl+K</kbd>
        </button>
        <button
          type="button"
          onClick={() => setShowShortcutsModal(true)}
          title={zh ? '查看快捷键与技巧（?）' : 'Keyboard Shortcuts & Tips (?)'}
          className="hidden sm:inline-flex items-center justify-center h-5 min-w-[20px] px-1.5 rounded-full border border-border/60 bg-background/40 hover:bg-accent/80 hover:text-foreground font-mono text-[10.5px] text-muted-foreground cursor-pointer transition-colors"
          aria-label={zh ? '快捷键' : 'Shortcuts'}
        >
          ?
        </button>
      </div>
      <div className="expandable-text text-xs text-muted-foreground">
        <span>© 2026 Zhenguo Wang</span>
      </div>
    </div>
  );
};

export default Footer;
