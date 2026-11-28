import { useEffect, useRef, useState } from "react";
import { About } from "./About.tsx";
import type { Profile } from "./ConnectForm.tsx";
import { label } from "./profiles.ts";
import { SavedList } from "./SavedList.tsx";
import { loadTabs, saveTabs, type SavedTab } from "./saved.ts";
import { Workspace, type TabMeta } from "./Workspace.tsx";

const SIDEBAR = "dbu.sidebar";
const PANEL = "dbu.savedPanel";
const fresh: TabMeta = { title: "New connection", connected: false, busy: false };

export function App() {
  const [restored] = useState(loadTabs);
  const [tabs, setTabs] = useState(() => restored.tabs.map((t) => t.id));
  const [active, setActive] = useState(restored.active);
  const [meta, setMeta] = useState<Record<number, TabMeta>>({});
  const [sidebar, setSidebar] = useState(() => localStorage.getItem(SIDEBAR) !== "hidden");
  const nextId = useRef(Math.max(...restored.tabs.map((t) => t.id)) + 1);
  const saved = useRef(new Map<number, SavedTab>(restored.tabs.map((t) => [t.id, t])));
  const shown = useRef({ tabs, active });
  shown.current = { tabs, active };
  const persist = () =>
    saveTabs(shown.current.tabs.map((id) => saved.current.get(id) ?? { id }), shown.current.active);
  useEffect(persist, [tabs, active]);

  const [panel, setPanel] = useState(() => localStorage.getItem(PANEL) !== "hidden");
  const [requests, setRequests] = useState<Record<number, { profile: Profile; nonce: number }>>({});
  const nonce = useRef(0);
  const [about, setAbout] = useState(false);
  useEffect(() => localStorage.setItem(PANEL, panel ? "shown" : "hidden"), [panel]);

  const toggleSidebar = () => setSidebar((shown) => !shown);
  useEffect(() => localStorage.setItem(SIDEBAR, sidebar ? "shown" : "hidden"), [sidebar]);
  useEffect(() => {
    const mac = /Mac/.test(navigator.platform);
    const key = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (e.key.toLowerCase() === "b" && (mac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  function add() {
    const id = nextId.current++;
    setTabs((all) => [...all, id]);
    setActive(id);
  }

  // Use the current tab if it is free, so an open connection is never replaced.
  function openSaved(profile: Profile) {
    let id = active;
    if (meta[id]?.connected || meta[id]?.busy) {
      id = nextId.current++;
      setTabs((all) => [...all, id]);
      setActive(id);
    }
    saved.current.set(id, { ...saved.current.get(id), id, profile });
    persist();
    setMeta((all) => ({ ...all, [id]: { ...(all[id] ?? fresh), title: label(profile) } }));
    setRequests((all) => ({ ...all, [id]: { profile, nonce: ++nonce.current } }));
  }

  function close(id: number) {
    const tab = meta[id] ?? fresh;
    if (tab.connected && !confirm(`Close "${tab.title}" and disconnect?`)) return;
    const index = tabs.indexOf(id);
    const rest = tabs.filter((other) => other !== id);
    if (rest.length === 0) rest.push(nextId.current++);
    saved.current.delete(id);
    setTabs(rest);
    if (id === active) setActive(rest[Math.min(index, rest.length - 1)]);
  }

  return (
    <div className="app">
      <div className="tabbar">
        <span className="logo"><img src="/favicon.svg" alt="" />db-unkernal</span>
        <div role="tablist" aria-label="Connections">
          {tabs.map((id) => {
            const tab = meta[id] ?? fresh;
            return (
              <div key={id} className={id === active ? "tab active" : "tab"}>
                <button role="tab" aria-selected={id === active} onClick={() => setActive(id)} title={tab.title}>
                  <i className={tab.busy ? "dot busy" : tab.connected ? "dot" : "dot off"} />
                  <span>{tab.title}</span>
                </button>
                <button className="close" aria-label={`Close ${tab.title}`} onClick={() => close(id)}>×</button>
              </div>
            );
          })}
        </div>
        <button className="add" aria-label="New connection tab" title="New connection tab" onClick={add}>+</button>
        <span className="spacer" />
        <button className="about-toggle" onClick={() => setAbout(true)}>About</button>
        <button className="saved-toggle" aria-pressed={panel} onClick={() => setPanel(!panel)}>Saved DBs</button>
      </div>
      <div className={panel ? "main with-saved" : "main"}>
        <div className="tabpanels">
      {/* Every tab stays mounted, so switching keeps its editor, results and running query. */}
      {tabs.map((id) => (
        <div key={id} className="tabpanel" role="tabpanel" hidden={id !== active}>
          <Workspace request={requests[id]} saved={saved.current.get(id) ?? { id }}
            onSave={(changes) => {
              saved.current.set(id, { ...saved.current.get(id), ...changes, id });
              persist();
            }}
            sidebar={sidebar} onToggleSidebar={toggleSidebar}
            onMeta={(next) => setMeta((all) => ({ ...all, [id]: next }))} />
        </div>
      ))}
        </div>
        <SavedList shown={panel} onOpen={openSaved} />
      </div>
      {about && <About onClose={() => setAbout(false)} />}
    </div>
  );
}
