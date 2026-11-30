import { useSyncExternalStore } from "react";
import { DbIcon } from "./Bot.tsx";
import type { Profile } from "./ConnectForm.tsx";
import { engineOf } from "./engines.ts";
import { getProfiles, identity, keyIdentity, label, notifyProfiles, removeProfile, subscribeProfiles } from "./profiles.ts";
import { forgetPassword, hasPassword } from "./vault.ts";

/** The saved databases, down the right-hand side. */
export function SavedList({ shown, onOpen }: { shown: boolean; onOpen: (profile: Profile) => void }) {
  const profiles = useSyncExternalStore(subscribeProfiles, getProfiles);

  function remove(profile: Profile) {
    if (!confirm(`Delete the saved connection "${label(profile)}"?`)) return;
    removeProfile(profile);
    // Another saved entry may point at the same login.
    if (!getProfiles().some((p) => identity(p) === identity(profile))) {
      forgetPassword(identity(profile));
      forgetPassword(keyIdentity(profile));
    }
  }

  return (
    <div className={shown ? "saved-panel" : "saved-panel closed"} role="complementary" aria-label="Saved databases" inert={!shown}>
      <div className="saved-inner">
        <span className="label">Saved databases · {profiles.length}</span>
        {profiles.length === 0 && <p className="muted">Use “Save connection” or “Remember password” to list one here.</p>}
        <ul>
          {profiles.map((profile) => (
            <li key={label(profile)}>
              <button className="open" title="Open this database" onClick={() => onOpen(profile)}>
                <span><DbIcon />{label(profile)}</span>
                <small>{profile.host}:{profile.port}/{profile.database}</small>
                <small>{engineOf(profile.engine).label}</small>
                <small>{profile.user}{profile.readOnly ? " · read-only" : ""}{hasPassword(identity(profile)) ? " · 🔑 saved" : ""}</small>
              </button>
              <div>
                {hasPassword(identity(profile)) && (
                  <button className="ghost" onClick={() => (forgetPassword(identity(profile)), forgetPassword(keyIdentity(profile)), notifyProfiles())}>Forget password</button>
                )}
                <button className="ghost" aria-label={`Delete ${label(profile)}`} onClick={() => remove(profile)}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
