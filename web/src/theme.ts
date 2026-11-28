import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

const view = EditorView.theme(
  {
    "&": { height: "100%", color: "var(--text)", backgroundColor: "transparent", fontSize: "13.5px" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.7" },
    ".cm-content": { caretColor: "var(--accent)", padding: "10px 0" },
    ".cm-cursor": { borderLeft: "2px solid var(--accent)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
      { backgroundColor: "rgba(56, 225, 200, .2)" },
    ".cm-gutters": { backgroundColor: "transparent", color: "var(--faint)", border: "none" },
    ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, .035)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--accent)" },
    ".cm-tooltip": { backgroundColor: "var(--raised)", border: "1px solid var(--line)", borderRadius: "8px" },
    ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--accent-soft)", color: "var(--text)" },
    ".cm-panels": { backgroundColor: "var(--raised)", color: "var(--text)" },
  },
  { dark: true },
);

const highlight = HighlightStyle.define([
  { tag: t.keyword, color: "#8fa8ff", fontWeight: "600" },
  { tag: [t.string, t.special(t.string)], color: "#9be48a" },
  { tag: [t.number, t.bool, t.null], color: "#ffb86b" },
  { tag: t.comment, color: "#5d6b85", fontStyle: "italic" },
  { tag: [t.typeName, t.standard(t.name)], color: "#ff8fc7" },
  { tag: [t.operator, t.punctuation], color: "#8b9bb8" },
]);

export const editorTheme = [view, syntaxHighlighting(highlight)];
