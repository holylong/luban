export type FileEditMode = "new-file" | "new-folder" | "rename";

/** The inline row that names a new entry or renames an existing one. */
export interface FileEdit {
  mode: FileEditMode;
  /** Folder the entry lands in; "" is the workspace root. */
  dir: string;
  /** Path of the entry being renamed; absent for the create modes. */
  path?: string;
  value: string;
}

/** Last segment of a workspace path. */
export function entryName(path: string): string {
  return path.split("/").pop() ?? path;
}

/**
 * True when Enter would not change anything on disk, i.e. a rename submitted
 * under its current name. The workspace service answers `from === to` with
 * "already exists", and that error used to keep the row open: an unchanged
 * name is a cancel, not a failure.
 */
export function closesWithoutWriting(edit: FileEdit | undefined, value: string): boolean {
  if (!edit || edit.mode !== "rename" || !edit.path) return false;
  return value.trim() === entryName(edit.path);
}
