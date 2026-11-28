import { javascript } from "@codemirror/lang-javascript";
import { Cassandra, MySQL, PostgreSQL, sql } from "@codemirror/lang-sql";
import { Compartment, Prec } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { basicSetup, EditorView } from "codemirror";
import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import type { Engine } from "./engines.ts";
import { editorTheme } from "./theme.ts";

const DIALECTS = { postgres: PostgreSQL, mysql: MySQL, cassandra: Cassandra };

function highlighting(language: Engine["language"], schema?: Record<string, string[]>) {
  if (language === "plain") return [];
  if (language === "javascript") return javascript();
  return sql({ dialect: DIALECTS[language], schema });
}

export interface EditorHandle {
  /** The selection if there is one, otherwise the whole document. */
  text: () => string;
  replace: (text: string) => void;
  /** Replaces the document, shows its first line and flashes the editor. ⌘Z undoes it. */
  open: (text: string) => void;
}

interface Props {
  ref: Ref<EditorHandle>;
  onRun: () => void;
  initial: string;
  onChange: (text: string) => void;
  tables: Record<string, string[]>;
  language: Engine["language"];
}

export function Editor({ ref, onRun, initial, onChange, tables, language: kind }: Props) {
  const parent = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  const run = useRef(onRun);
  run.current = onRun;
  const changed = useRef(onChange);
  changed.current = onChange;
  const language = useRef(new Compartment());

  useEffect(() => {
    view.current = new EditorView({
      parent: parent.current!,
      doc: initial,
      extensions: [
        Prec.highest(keymap.of([{ key: "Mod-Enter", run: () => (run.current(), true) }])),
        editorTheme,
        EditorView.updateListener.of((u) => u.docChanged && changed.current(u.state.doc.toString())),
        basicSetup,
        language.current.of(highlighting(kind)),
      ],
    });
    return () => view.current?.destroy();
  }, []);

  useEffect(() => {
    view.current?.dispatch({
      effects: language.current.reconfigure(highlighting(kind, tables)),
    });
  }, [tables, kind]);

  useImperativeHandle(ref, () => ({
    open: (text: string) => {
      const v = view.current!;
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: 0 }, scrollIntoView: true });
      v.focus();
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      parent.current!.animate(
        [{ background: "rgba(111, 180, 255, .45)" }, { background: "transparent" }],
        { duration: 800, easing: "ease-out" },
      );
    },
    text: () => {
      const state = view.current!.state;
      const { from, to } = state.selection.main;
      return from === to ? state.doc.toString() : state.sliceDoc(from, to);
    },
    replace: (text: string) => {
      const v = view.current!;
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: text.length } });
      v.focus();
    },
  }));

  return <div className="editor" ref={parent} />;
}
