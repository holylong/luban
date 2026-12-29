import { terminalCapabilities } from "./terminal-capabilities.js";

// conhost's font and locale can make ·, arrows and … occupy two cells, even
// with code page 65001. Others (notably the prompt and spinner) may be missing.
const fallback: Record<string, string> = {
  "↑↓": "Up/Down", "←/→": "Left/Right", "↑/↓": "Up/Down",
  "·": "|", "…": "...", "✦": "*", "🏮": "*", "⌁": "!", "⏎": "+", "⧉": "+",
  "❯": ">", "▸": ">", "›": ">", "↳": ">", "→": ">", "←": "<", "↑": "Up", "↓": "Down",
  "✓": "+", "✗": "x", "●": "*", "○": "-", "■": "#", "⏸": "=", "⊘": "-",
  "📱": "@", "✅": "+", "❌": "x", "📤": ">", "📥": "<", "📨": "<", "–": "-", "—": "-", "×": "x", "−": "-",
  "•": "*", "▏": "|", "┃": "|", "☑": "[x]", "☐": "[ ]",
};

/** For existing static labels, e.g. entries in the command help table. */
export function uiLabel(label: string): string {
  if (!terminalCapabilities().plainGlyphs) return label;
  return label.replace(/↑\/?↓|←\/→|[^\x00-\x7f]/gu, char => fallback[char] ?? char);
}

/** Adapt only literal decorations, before Ink measures them. Never substitute
 * characters in interpolated names, paths, drafts, code or model output. */
export function ui(parts: TemplateStringsArray, ...values: (string | number)[]): string {
  let result = uiLabel(parts[0]);
  for (let i = 0; i < values.length; i++) result += values[i] + uiLabel(parts[i + 1]);
  return result;
}
