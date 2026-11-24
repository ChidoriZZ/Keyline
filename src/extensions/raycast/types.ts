import type { Searchable } from "../../shared/search";

export type CommandArgument = { name: string; placeholder: string; required: boolean };
export type ExtensionCommand = Searchable & {
  id: string;
  iconDataUrl?: string;
  mode: "no-view" | "view";
  arguments: CommandArgument[];
};

export interface ViewAction {
  item: string;
  title: string;
  revision: string;
  confirmed?: boolean;
}

export interface ListAction {
  title: string;
  style?: "regular" | "destructive";
  shortcut?: { modifiers: string[]; key: string };
}

export interface ListItem {
  id: string;
  title: string;
  subtitle?: string;
  keywords: string[];
  accessories: { text?: string; date?: string; tooltip?: string }[];
  actions: ListAction[];
}

export interface ExtensionList {
  type: "list";
  items: ListItem[];
  filtering: boolean;
  placeholder: string;
  emptyTitle: string;
}

export interface CommandResult {
  message?: string;
  revision: string;
  view?: ExtensionList;
  confirmation?: { title: string; message?: string; primaryTitle: string };
}

export interface OpenView {
  command: ExtensionCommand;
  arguments: Record<string, string>;
  session: string;
  result: CommandResult;
}
