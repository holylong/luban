type Listener = (dir: string) => void;

const listeners = new Set<Listener>();

/**
 * 「在终端中打开」: the file tree asks the console column to focus its terminal
 * and `cd` into a folder. A function bus keeps the tree from having to know the
 * console's shape, and both panes stay mountable in any order.
 */
export function openTerminalAt(dir: string): void {
  for (const listener of [...listeners]) listener(dir);
}

export function subscribeTerminalOpen(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
