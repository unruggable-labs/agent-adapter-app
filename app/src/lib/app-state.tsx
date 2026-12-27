import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Address } from "viem";
import { useAccount } from "wagmi";
import { api, type Overview } from "./api";
import { ACTORS, PERSONA_WRITES, shortHex } from "./chain";
import { notifySearch } from "./url";

/**
 * Who signs. On the local devnet it's a demo persona (anvil key, picked in the sidebar);
 * on public networks it's the user's connected wallet, or null when disconnected. Every
 * page and write path works in terms of this — the persona system is devnet tooling only.
 */
export interface Signer {
  address: Address;
  label: string;
  /** true = anvil persona (local devnet); false = real connected wallet */
  isPersona: boolean;
  actorIndex: number;
}

/** "loading" only until the first fetch resolves; a later poll failing keeps the last good data
 *  on screen rather than blanking a page the user is reading. */
export type LoadStatus = "loading" | "ready" | "error";

interface AppState {
  route: string;
  navigate: (r: string) => void;
  actorIndex: number;
  setActorIndex: (i: number) => void;
  signer: Signer | null;
  overview: Overview | null;
  status: LoadStatus;
  /** Counts up on every poll and every settle after a write. Pages re-fetch their own data on it - see useLive. */
  tick: number;
  refresh: () => Promise<void>;
  toast: (msg: string) => void;
}

const Ctx = createContext<AppState>(null as unknown as AppState);
export const useApp = () => useContext(Ctx);

export function AppProvider({ children }: { children: ReactNode }) {
  // Path routes (/identity/<ubid>, /address/<addr>, ...) so a shared link carries the page in
  // the part of the URL servers and crawlers see. Old hash links still land: #/x becomes /x.
  const [route, setRoute] = useState(() => {
    if (location.hash.startsWith("#/")) {
      const path = location.hash.slice(1);
      history.replaceState(null, "", path);
      return path;
    }
    return location.pathname || "/";
  });
  const [actorIndex, setActorIndex] = useState(0);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [tick, setTick] = useState(0);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const settling = useSyncExternalStore(onSettling, () => settlingNow);
  const [status, setStatus] = useState<LoadStatus>("loading");
  const { address: connectedAddress } = useAccount();

  const signer: Signer | null = PERSONA_WRITES
    ? {
        address: ACTORS[actorIndex].address,
        label: ACTORS[actorIndex].name,
        isPersona: true,
        actorIndex,
      }
    : connectedAddress
      ? {
          address: connectedAddress.toLowerCase() as Address,
          label: shortHex(connectedAddress, 8),
          isPersona: false,
          actorIndex: -1,
        }
      : null;

  useEffect(() => {
    const onPop = () => setRoute(location.pathname || "/");
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // The poll fetches only the overview - a few hundred bytes - and tells the pages to re-ask
  // their own questions. Nothing downloads the registry.
  const refresh = useCallback(async () => {
    setTick((t) => t + 1);
    try {
      setOverview(await api.overview());
      setStatus("ready");
    } catch {
      setStatus((s) => (s === "ready" ? s : "error"));
    }
  }, []);

  useEffect(() => {
    refresh();
    // A hidden tab doesn't poll; it catches up the moment it is looked at again. Every 12 s while
    // it's in view: the indexer reads new blocks every 12-30 s, so sooner shows nothing new, and
    // every visitor's poll counts toward the API's per-address limit (indexer/src/ratelimit.ts).
    const t = setInterval(() => !document.hidden && refresh(), 12_000);
    const onShow = () => !document.hidden && refresh();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [refresh]);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 3500);
  }, []);

  // A target may carry a query string (/identities?chain=base): the route is the path, the
  // query is for the page's own readers (lib/url.ts), told it changed.
  const navigate = useCallback((r: string) => {
    if (r !== location.pathname + location.search) history.pushState(null, "", r);
    setRoute(r.split("?")[0] || "/");
    notifySearch();
    window.scrollTo({ top: 0 });
  }, []);

  return (
    <Ctx.Provider
      value={{
        route,
        navigate,
        actorIndex,
        setActorIndex,
        signer,
        overview,
        status,
        tick,
        refresh,
        toast,
      }}
    >
      {children}
      {toastMsg ? <div className="toast fade-in">{toastMsg}</div> : settling > 0 && <div className="toast">Confirmed. Waiting for it to show here - up to a minute.</div>}
    </Ctx.Provider>
  );
}

/**
 * Data a page asks the indexer for, kept live: fetched now, again on every tick (the poll, or a
 * settle after a write), and afresh when its inputs change. The last good value stays on screen
 * while a later fetch fails; a change of inputs reports loading until the new answer arrives.
 * `load` returning null means there is nothing to ask yet.
 */
export function useLive<T>(load: () => Promise<T> | null, deps: unknown[]): { data: T | null; status: LoadStatus; error: unknown } {
  const { tick } = useApp();
  const key = JSON.stringify(deps);
  const [state, setState] = useState<{ key: string; data: T | null; status: LoadStatus; error: unknown }>({ key: "", data: null, status: "loading", error: null });
  useEffect(() => {
    const request = load();
    if (!request) {
      setState({ key, data: null, status: "ready", error: null });
      return;
    }
    let cancelled = false;
    request
      .then((data) => !cancelled && setState({ key, data, status: "ready", error: null }))
      .catch((error) => !cancelled && setState((s) => (s.key === key && s.data !== null ? { ...s, error } : { key, data: null, status: "error", error })));
    return () => {
      cancelled = true;
    };
  }, [key, tick]);
  if (state.key !== key) return { data: null, status: "loading", error: null };
  return { data: state.data, status: state.status, error: state.error };
}

// How many writes are waiting to show, for the note that says so (the provider renders it).
let settlingNow = 0;
const settlingHeard = new Set<() => void>();
const onSettling = (heard: () => void) => {
  settlingHeard.add(heard);
  return () => void settlingHeard.delete(heard);
};
const setSettling = (by: number) => {
  settlingNow += by;
  for (const heard of settlingHeard) heard();
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the indexer has caught up with a just-mined write, then refresh app data. Given the
 * write's result it waits for the chain's index to reach the block it landed in - the indexer
 * looks at a chain about once a minute, so a fixed couple of seconds showed the page as it was
 * before the write, with its button still there to press again. Whoever calls keeps its button
 * busy until this returns. It gives up after two and a half minutes and refreshes anyway.
 */
export async function settle(refresh: () => Promise<void>, wrote?: { mined?: { chain: string; block: bigint } }) {
  const mined = wrote?.mined;
  if (!mined) {
    await pause(2600);
    return refresh();
  }
  setSettling(1);
  try {
    const until = Date.now() + 150_000;
    await pause(1500);
    while (Date.now() < until) {
      const at = await api.overview().then((o) => o.chains?.find((c) => c.chain === mined.chain)?.syncedTo, () => undefined);
      // An indexer that doesn't say how far it is: nothing to wait on.
      if (at === undefined && Date.now() > until - 145_000) break;
      if (at && BigInt(at) >= mined.block) break;
      await pause(5000);
    }
    // The rows the API reads are written just after the block is folded.
    await pause(1500);
  } finally {
    setSettling(-1);
  }
  await refresh();
}
