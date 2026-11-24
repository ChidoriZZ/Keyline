import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { menuCommandId, type MenuCommand } from "../extensions/commands";
import type { DesktopContext, SearchContext } from "../../packages/sdk/index.js";

interface CommandPreference {
  scope: string;
  commandId: string;
  weight: number;
  deliberate: number;
  updatedAt: number;
}

export interface CommandUse {
  scopes: string[];
  commandId: string;
  deliberate: boolean;
  recorded: boolean;
}

const HALF_LIFE = 21 * 24 * 60 * 60 * 1000;
const DETAIL_USE_DELAY = 1500;

function fingerprint(value: string) {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(value.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

export function preferenceCommandId(command: MenuCommand) {
  if (command.kind === "app") {
    const { name, alias, location } = command.application;
    return fingerprint(JSON.stringify(["app", name, alias, location]));
  }
  return fingerprint(menuCommandId(command));
}

function resultScope(kind: string, matches: MenuCommand[], complete: boolean) {
  if (!complete || matches.length < 2) return [];
  const ids = matches.map(preferenceCommandId).sort().join(":");
  return [`results:${fingerprint(`${kind}:${ids}`)}`];
}

type SelectionContext = Pick<DesktopContext, "appId" | "region" | "target" | "selectedText"> & {selectedImage?: unknown};

export function contextPreferenceScopes(context: SelectionContext, commands: MenuCommand[], matches: MenuCommand[], complete: boolean) {
  const kind = context.selectedImage ? "image" : context.selectedText?.trim() ? "text" : "other";
  const selection = !context.selectedImage && (context.region === "link" || context.target?.kind === "link") ? "link" : kind;
  const app = fingerprint(`${context.appId}:${selection}`);
  const scopes = [`app:${app}`, ...resultScope(kind, matches, complete), "global"];
  if (complete && commands.length > 1) {
    const choices = commands.map(preferenceCommandId).sort().join(":");
    scopes.unshift(`choices:${fingerprint(`${app}:${choices}`)}`);
  }
  return scopes;
}

export function launcherPreferenceScopes(input: SearchContext, matches: MenuCommand[], complete: boolean) {
  const kind = input.image ? "image" : input.query.trim() ? "text" : "other";
  return [...resultScope(kind, matches, complete), `input:${fingerprint(kind)}`, "global"];
}

function preferenceScore(entry: CommandPreference | undefined, scope: string, now: number) {
  const global = scope === "global";
  if (!entry || entry.deliberate < (global ? 4 : 2)) return 0;
  const age = Math.max(0, now - entry.updatedAt);
  const weight = entry.weight * Math.pow(0.5, age / HALF_LIFE);
  if (weight < (global ? 3 : 1.25)) return 0;
  // Small differences in recency should not reshuffle otherwise equivalent choices.
  return Math.floor(weight * 4);
}

export function rankCommands<T extends MenuCommand>(
  commands: T[], scopes: string[], history: CommandPreference[], relevance?: (command: T) => number,
): T[] {
  if (commands.length < 2 || (!history.length && !relevance)) return commands;
  const now = Date.now();
  const relevant = new Map(history.map((entry) => [`${entry.scope}:${entry.commandId}`, entry]));
  const candidates = commands.map((command) => {
    const id = preferenceCommandId(command);
    const scores = scopes.map((scope) => preferenceScore(relevant.get(`${scope}:${id}`), scope, now));
    return { command, scores, relevance: relevance?.(command) ?? 0 };
  });
  candidates.sort((left, right) => {
    if (left.relevance !== right.relevance) return left.relevance - right.relevance;
    for (let i = 0; i < scopes.length; i++) {
      const difference = right.scores[i] - left.scores[i];
      if (difference) return difference;
    }
    return 0;
  });
  return candidates.map(({ command }) => command);
}

export function keepCommandOrder<T extends MenuCommand>(commands: T[], previous: string[]) {
  const available = new Map(commands.map((command) => [menuCommandId(command), command]));
  const ordered = previous.flatMap((id) => {
    const entry = available.get(id);
    available.delete(id);
    return entry ? [entry] : [];
  });
  return [...ordered, ...available.values()];
}

export function createCommandUse(command: MenuCommand, scopes: string[], candidateCount: number, deliberate: boolean): CommandUse | undefined {
  if (!scopes.length || candidateCount < 2) return;
  return { scopes, commandId: preferenceCommandId(command), deliberate, recorded: false };
}

export function useCommandPreferences() {
  const [history, setHistory] = useState<CommandPreference[]>([]);
  const latest = useRef(0);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const detailUse = useRef<CommandUse | undefined>(undefined);
  const detailTimer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      await writes.current;
      const snapshot = await invoke<CommandPreference[]>("command_preferences_snapshot");
      if (latest.current === request && Array.isArray(snapshot)) setHistory(snapshot);
    } catch {
      // A preference read should not prevent showing commands.
    }
  }, []);

  const stopDetail = useCallback(() => {
    window.clearTimeout(detailTimer.current);
    detailTimer.current = undefined;
    detailUse.current = undefined;
  }, []);

  useEffect(() => {
    const listener = listen("command-preferences-changed", () => { void refresh(); }).catch(() => undefined);
    return () => {
      ++latest.current;
      stopDetail();
      void listener.then((unlisten) => unlisten?.());
    };
  }, [refresh, stopDetail]);

  function record(selection: CommandUse | undefined) {
    if (!selection || selection.recorded) return;
    selection.recorded = true;
    if (detailUse.current === selection) {
      window.clearTimeout(detailTimer.current);
      detailTimer.current = undefined;
    }
    const { scopes, commandId, deliberate } = selection;
    writes.current = writes.current
      .then(() => invoke<void>("record_command_preference", { scopes, commandId, deliberate }))
      .catch(() => {});
    void refresh();
  }

  function beginDetail(selection: CommandUse | undefined) {
    stopDetail();
    detailUse.current = selection;
  }

  function detailReady() {
    const selection = detailUse.current;
    if (!selection || selection.recorded || detailTimer.current !== undefined) return;
    detailTimer.current = window.setTimeout(() => {
      detailTimer.current = undefined;
      if (detailUse.current === selection) record(selection);
    }, DETAIL_USE_DELAY);
  }

  return {
    history, refresh, record, beginDetail, stopDetail, detailReady,
    currentDetail: () => detailUse.current,
    recordDetail: () => record(detailUse.current),
  };
}
