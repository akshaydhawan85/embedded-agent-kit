/**
 * Styles live inside the shadow root, so they cannot leak into the host page,
 * and `:host { all: initial }` stops inherited host styles (fonts, colors,
 * line height) from reaching in.
 */
export const styles = /* css */ `
:host {
  all: initial;
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 2147483000;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.45;
  color: #1c2430;
  color-scheme: light;
  --eak-accent: #2453d4;
  --eak-accent-ink: #ffffff;
  --eak-surface: #ffffff;
  --eak-muted: #5d6878;
  --eak-line: #e2e6ee;
  --eak-soft: #f3f5f9;
}
:host([inline]) { position: static; display: block; }
:host([hidden]) { display: none; }
*, *::before, *::after { box-sizing: border-box; }
button, textarea { font: inherit; color: inherit; }

.launcher {
  width: 56px; height: 56px; border-radius: 50%; border: 0; cursor: pointer;
  background: var(--eak-accent); color: var(--eak-accent-ink);
  box-shadow: 0 8px 24px rgba(20, 40, 90, 0.28); font-size: 22px;
}
.panel {
  width: 380px; height: min(620px, calc(100vh - 48px)); display: flex; flex-direction: column;
  background: var(--eak-surface); border: 1px solid var(--eak-line); border-radius: 16px;
  box-shadow: 0 18px 48px rgba(20, 40, 90, 0.22); overflow: hidden;
}
.header {
  display: flex; align-items: center; gap: 10px; padding: 14px 16px;
  border-bottom: 1px solid var(--eak-line); background: var(--eak-soft);
}
.title { font-weight: 650; flex: 1; }
.status { font-size: 12px; color: var(--eak-muted); display: flex; align-items: center; gap: 6px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #2e9d5b; }
.dot.reconnecting, .dot.connecting { background: #d99a1e; }
.icon-button { border: 0; background: transparent; cursor: pointer; font-size: 18px; color: var(--eak-muted); padding: 2px 6px; border-radius: 6px; }
.icon-button:hover { background: var(--eak-line); }

.log { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
.empty { color: var(--eak-muted); text-align: center; margin: auto 12px; }
.bubble { max-width: 86%; padding: 9px 12px; border-radius: 14px; white-space: pre-wrap; word-wrap: break-word; }
.bubble.user { align-self: flex-end; background: var(--eak-accent); color: var(--eak-accent-ink); border-bottom-right-radius: 4px; }
.bubble.assistant { align-self: flex-start; background: var(--eak-soft); border-bottom-left-radius: 4px; }
.bubble.assistant.streaming::after { content: "▍"; color: var(--eak-muted); margin-left: 1px; }
.tools { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
.chip { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #e7ecf8; color: #2c3e6b; }
.chip.failed { background: #fbe9e9; color: #8a2424; }
.notice { align-self: center; font-size: 12px; color: var(--eak-muted); padding: 4px 10px; border-radius: 999px; background: var(--eak-soft); max-width: 92%; text-align: center; }
.notice.success { color: #1f6e43; background: #e8f5ee; }
.notice.warn { color: #7a5300; background: #fdf3df; }
.notice.error { color: #8a2424; background: #fbe9e9; }

.confirm { margin: 0 16px 10px; padding: 12px; border: 1px solid #f0c36d; background: #fffaf0; border-radius: 12px; }
.confirm p { margin: 0 0 10px; }
.confirm .why { color: var(--eak-muted); font-size: 12px; margin-top: -6px; }
.row { display: flex; gap: 8px; }
.btn { border: 1px solid var(--eak-line); background: var(--eak-surface); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
.btn.primary { background: var(--eak-accent); color: var(--eak-accent-ink); border-color: var(--eak-accent); }

.suggestions { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 16px 10px; }
.suggestion { border: 1px solid #c9d3ea; background: var(--eak-surface); color: #24408f; border-radius: 999px; padding: 4px 10px; font-size: 12px; cursor: pointer; }

.composer { display: flex; gap: 8px; padding: 12px; border-top: 1px solid var(--eak-line); }
.composer textarea {
  flex: 1; resize: none; height: 40px; max-height: 120px; padding: 9px 12px;
  border: 1px solid var(--eak-line); border-radius: 10px; outline: none; background: var(--eak-surface);
}
.composer textarea:focus { border-color: var(--eak-accent); }
.send { border: 0; border-radius: 10px; padding: 0 14px; cursor: pointer; background: var(--eak-accent); color: var(--eak-accent-ink); font-weight: 600; }
.send.stop { background: #39404d; }
.send:disabled { opacity: 0.5; cursor: default; }

.highlight {
  position: fixed; pointer-events: none; border: 3px solid #f4b400; border-radius: 8px;
  box-shadow: 0 0 0 4px rgba(244, 180, 0, 0.25); transition: opacity 0.4s ease;
}
`;
