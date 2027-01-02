const mutations = ["create", "insert", "str_replace"];
const editors = new Map<string, ReadonlySet<string>>([
  ["str_replace_editor", new Set([...mutations, "undo_edit"])],
  ["str_replace_based_edit_tool", new Set(mutations)],
]);

// The command field names an editor action, not a shell command.
export function editorMutations(toolName?: string): ReadonlySet<string> | undefined {
  return editors.get(toolName?.trim().toLowerCase() ?? "");
}
