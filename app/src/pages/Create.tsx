import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { encodeFunctionData, isAddress, type Address, type Hex } from "viem";
import { Ubid, Addr, Badge, Empty, Spinner, Tip } from "../components/ui";
import { useApp, useLive, settle } from "../lib/app-state";
import { adapterOf, api } from "../lib/api";
import { ChainIcon } from "../components/chains";
import { adapterAbi, chainLabel, clientFor, displayName, HOME_ID, NETWORKS, shortHex, type NetworkId } from "../lib/chain";
import { useAccount } from "wagmi";
import { canSend, revertReason, sendTx } from "../lib/tx";
import { CodeBlock, CopyButton } from "../components/code";
import { EnsRecords } from "../components/ens-records";
import { ENS_CHAIN, ensAppUrl, ensManifestUrl, ownedEnsNames, resolveEnsName, type EnsTarget, type OwnedEnsName } from "../lib/ens";

/**
 * Create an identity, one question at a time.
 *
 *  1. What are you registering? (a token, your own address, a contract) - plain words.
 *  2. Which one? - the coordinates.
 *  3. Who controls it? - the standard, as a visible dropdown the probe preselects. The standard is
 *     part of the UBID, so it is never guessed silently, and never asked as a bare enum either:
 *     every option is a sentence about who can change the record.
 *  4. Claim it - or, for a contract that has to speak for itself, the code and calls it needs.
 *
 * An ENS name is a token too, but nobody knows its contract and id: on Ethereum the wizard takes
 * the name and works those out (lib/ens.ts), then carries on as for any token.
 *
 * Authority is decided by simulating the real call, so the preflight and the contract's own
 * check are the same code path: delegate.xyz delegations pass here exactly when they pass there.
 */

type Kind = "token" | "eoa" | "contract";
type Mode = "claim" | "register";

interface StandardInfo {
  standard: number;
  name: string;
  /** Who can change the record, in a few words - the dropdown label. */
  short: string;
  /** The same, as one full sentence - shown under the dropdown. */
  rule: string;
}

const STANDARDS: StandardInfo[] = [
  { standard: 0, name: "ERC721", short: "whoever owns the token", rule: "Whoever owns the token (ownerOf), or a wallet the owner has authorised to act for them via delegate.xyz." },
  { standard: 1, name: "ERC1155", short: "anyone holding a balance of the id", rule: "Anyone holding a balance of this id. Every holder is a controller. No authorising other wallets." },
  { standard: 2, name: "ERC6909", short: "anyone holding a balance of the id", rule: "Anyone holding a balance of this id. Every holder is a controller. No authorising other wallets." },
  { standard: 3, name: "ERC1155F", short: "the single owner (1155 with ownerOf)", rule: "An ERC-1155 contract that also has ownerOf: the single owner controls it, or a wallet they authorised via delegate.xyz." },
  { standard: 4, name: "ERC6909F", short: "the single owner (6909 with ownerOf)", rule: "An ERC-6909 contract that also has ownerOf: the single owner controls it, or a wallet they authorised via delegate.xyz." },
  { standard: 5, name: "ACCOUNT", short: "the contract itself", rule: "The address itself. A contract bound this way has to make the calls itself." },
  { standard: 6, name: "CONTRACT_OWNABLE", short: "its owner()", rule: "The contract's current owner(), or a wallet the owner has authorised to act for them via delegate.xyz." },
  { standard: 7, name: "CONTRACT_ADMIN", short: "its admins (AccessControl)", rule: "Anyone holding the contract's DEFAULT_ADMIN_ROLE (OpenZeppelin AccessControl)." },
];
const BY_STANDARD = Object.fromEntries(STANDARDS.map((s) => [s.standard, s])) as Record<number, StandardInfo>;
const OFFERED: Record<Kind, number[]> = { token: [0, 1, 2, 3, 4], eoa: [5], contract: [6, 7, 5] };

/** What the chain says about the subject - gathered once, then read for every standard. */
interface Facts {
  hasCode: boolean;
  name: string | null;
  ownerOf: Address | null; // token standards: ownerOf(tokenId), null when it reverts
  balance: bigint | null; // token standards: balanceOf(you, tokenId), null when it reverts
  supports: { erc721: boolean; erc1155: boolean; erc6909: boolean };
  owner: Address | null; // contract standards: owner()
  isAdmin: boolean; // contract standards: hasRole(DEFAULT_ADMIN_ROLE, you)
  /** contract: the connected wallet passes the ACCOUNT rule - it has been authorised via delegate.xyz. */
  isAccountDelegate: boolean;
}

const probeAbi = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "supportsInterface", stateMutability: "view", inputs: [{ type: "bytes4" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "hasRole", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [{ type: "bool" }] },
] as const;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const ZERO_ROLE = ("0x" + "00".repeat(32)) as Hex;

async function readOn<T>(chain: NetworkId, address: Address, functionName: string, args: unknown[] = []): Promise<T | null> {
  return clientFor(chain).readContract({ address, abi: probeAbi, functionName: functionName as never, args: args as never }).then((v: unknown) => v as T).catch(() => null);
}

/** What the chain says about the thing being bound - the wizard's probes, on the chain the identity will live on. */
async function gatherFacts(chain: NetworkId, kind: Kind, address: Address, tokenId: bigint, you: Address | null, accountDelegate: () => Promise<boolean>): Promise<Facts> {
  const read = <T,>(a: Address, fn: string, args: unknown[] = []) => readOn<T>(chain, a, fn, args);
  const code = await clientFor(chain).getCode({ address }).catch(() => undefined);
  const hasCode = !!code && code !== "0x";
  const me = you ?? ZERO_ADDRESS;
  const [name, ownerOf, balance, erc721, erc1155, erc6909, owner, isAdmin, isAccountDelegate] = await Promise.all([
    hasCode ? read<string>(address, "name") : null,
    kind === "token" ? read<Address>(address, "ownerOf", [tokenId]) : null,
    kind === "token" ? read<bigint>(address, "balanceOf", [me, tokenId]) : null,
    kind === "token" ? read<boolean>(address, "supportsInterface", ["0x80ac58cd"]) : null,
    kind === "token" ? read<boolean>(address, "supportsInterface", ["0xd9b67a26"]) : null,
    kind === "token" ? read<boolean>(address, "supportsInterface", ["0x0f632fb3"]) : null,
    kind === "contract" ? read<Address>(address, "owner") : null,
    kind === "contract" && you ? read<boolean>(address, "hasRole", [ZERO_ROLE, you]) : null,
    kind === "contract" && you && hasCode ? accountDelegate().catch(() => false) : false,
  ]);
  return {
    hasCode,
    name: name && name.length <= 64 ? name : null,
    ownerOf: ownerOf && ownerOf !== ZERO_ADDRESS ? (ownerOf.toLowerCase() as Address) : null,
    balance,
    supports: { erc721: !!erc721, erc1155: !!erc1155, erc6909: !!erc6909 },
    owner: owner && owner !== ZERO_ADDRESS ? (owner.toLowerCase() as Address) : null,
    isAdmin: !!isAdmin,
    isAccountDelegate: !!isAccountDelegate,
  };
}

/** The probe's pick, and why, in one line. The user can always override it in the dropdown. */
function suggest(kind: Kind, f: Facts, you: Address | null): { standard: number; why: string } {
  if (kind === "eoa") return { standard: 5, why: "Your own address: only it can speak for itself." };
  if (kind === "contract") {
    if (f.isAccountDelegate) return { standard: 5, why: "The contract has authorised your wallet to act for it on delegate.xyz, so you can speak as the contract itself." };
    if (f.owner && you && f.owner === you) return { standard: 6, why: "The contract's owner() is your address." };
    if (f.isAdmin) return { standard: 7, why: "Your address holds the contract's DEFAULT_ADMIN_ROLE." };
    if (f.owner) return { standard: 6, why: `The contract has an owner() - ${shortHex(f.owner, 10)} - which isn't you.` };
    return { standard: 5, why: "No owner() and no admin role found, so the contract would have to speak for itself." };
  }
  const { erc721, erc1155, erc6909 } = f.supports;
  if (f.ownerOf && erc1155 && !erc721) return { standard: 3, why: "The contract reports ERC-1155 and also answers ownerOf, so it can bind as a single-owner token." };
  if (f.ownerOf && erc6909 && !erc721) return { standard: 4, why: "The contract reports ERC-6909 and also answers ownerOf, so it can bind as a single-owner token." };
  if (f.ownerOf) return { standard: 0, why: `ownerOf answers (${shortHex(f.ownerOf, 10)}), the ERC-721 rule.` };
  if (erc6909) return { standard: 2, why: "The contract reports ERC-6909 and ownerOf does not answer, so control is by balance." };
  if (erc1155) return { standard: 1, why: "The contract reports ERC-1155 and ownerOf does not answer, so control is by balance." };
  if (f.balance !== null && f.balance > 0n) return { standard: 1, why: "ownerOf does not answer but you hold a balance of this id, so this looks like a balance token." };
  return { standard: 0, why: "ownerOf reverts for this id. Either the token doesn't exist yet (or is burned), in which case only the collection contract can claim it right now, or this is a balance token that doesn't advertise its interface - pick that rule if so." };
}

type Path = "wallet" | "developer";

/**
 * A link can carry the token to bind: /create?chain=ethereum&address=0x…&tokenId=7&standard=ERC721.
 * A collection's page links here for its own tokens, so a holder only signs. The standard comes
 * with the link because it is part of the UBID: the same token under another standard would be a
 * different record, outside the collection. Read once, when the page opens.
 */
interface Prefill {
  chain: string | null;
  address: string;
  tokenId: string;
  standard: number | null;
  /** /create?ens=name.eth: the name to bind, in place of the token's coordinates. */
  ens: string | null;
}

function readPrefill(): Prefill | null {
  const p = new URLSearchParams(location.search);
  // ?ens= with no name is "bind a name": the wizard opens on the choice, with the wallet's names to pick from.
  const ens = (p.get("ens") ?? "").trim();
  if (p.has("ens") && (!HOME_ID || HOME_ID === ENS_CHAIN)) return { chain: ENS_CHAIN, address: "", tokenId: "", standard: null, ens };
  const address = (p.get("address") ?? "").trim();
  if (!isAddress(address)) return null;
  const tokenId = (p.get("tokenId") ?? "").trim();
  const standard = STANDARDS.find((s) => s.name === (p.get("standard") ?? "").toUpperCase() && OFFERED.token.includes(s.standard));
  return { chain: p.get("chain"), address: address.toLowerCase(), tokenId: /^\d+$/.test(tokenId) ? tokenId : "", standard: standard?.standard ?? null, ens: null };
}

/** The root question: will this identity be created by signing here, or by a contract? */
export function CreatePage() {
  const [prefill] = useState(readPrefill);
  const [path, setPath] = useState<Path | null>(prefill ? "wallet" : null);
  const chain = useCreateChain(prefill?.chain ?? null);
  return (
    <div className="page fade-in">
      <h1 className="page-title">Create an identity</h1>
      <p className="page-sub">Give your agent an identity.</p>
      {!HOME_ID && <ChainChoice chain={chain.value} chains={chain.offered} onChange={chain.set} />}

      <Step n={1} title="How will this identity come to exist?">
        <Choice
          selected={path === "wallet"}
          onClick={() => setPath("wallet")}
          title="I'll sign a transaction here"
          sub="For a token I hold, my own address, or a contract I already control - including a Safe or smart wallet."
        />
        <Choice
          selected={path === "developer"}
          onClick={() => setPath("developer")}
          title="I'm writing a contract"
          sub="It will claim identities itself - for the tokens it mints, or for itself."
        />
      </Step>

      {chain.value && path === "wallet" && <WalletFlow key={chain.value} chain={chain.value} prefill={prefill} />}
      {chain.value && path === "developer" && <DeveloperFlow key={chain.value} chain={chain.value} />}
    </div>
  );
}

/**
 * The chain the identity will live on. A chain's own site has one. On the multichain explorer it
 * starts as the chain the wallet is on, where that is one the explorer follows, and the first
 * chain otherwise - the thing being bound (a token, a contract) lives on one chain, and the
 * identity has to live there too.
 */
function useCreateChain(asked: string | null): { value: NetworkId | null; offered: NetworkId[]; set: (c: NetworkId) => void } {
  const { overview } = useApp();
  const { chainId } = useAccount();
  const offered = HOME_ID ? [HOME_ID] : (overview?.chains?.map((c) => c.chain) ?? []);
  // A link's chain counts as picked: it wins over the wallet's chain once the chains are known.
  const [picked, setPicked] = useState<NetworkId | null>(asked as NetworkId | null);
  const walletChain = offered.find((c) => NETWORKS[c]?.chain.id === chainId) ?? null;
  const value = picked && offered.includes(picked) ? picked : walletChain ?? offered[0] ?? null;
  return { value, offered, set: setPicked };
}

function ChainChoice({ chain, chains, onChange }: { chain: NetworkId | null; chains: NetworkId[]; onChange: (c: NetworkId) => void }) {
  if (chains.length < 2) return null;
  return (
    <div className="field" style={{ marginBottom: 18 }}>
      <label>Chain</label>
      <div>
        <div className="seg" role="group" aria-label="Chain">
          {chains.map((c) => (
            <button key={c} className={chain === c ? "active" : ""} onClick={() => onChange(c)}>
              <span className="row" style={{ gap: 6 }}><ChainIcon id={c} size={14} />{chainLabel(c)}</span>
            </button>
          ))}
        </div>
      </div>
      <span className="hint">The chain the token, contract or address you're binding is on. The identity lives there too.</span>
    </div>
  );
}

/** Steps 2 to 5 for someone who will sign from the connected wallet. */
function WalletFlow({ chain, prefill }: { chain: NetworkId; prefill: Prefill | null }) {
  const { signer, overview, navigate, refresh, toast } = useApp();
  // What was picked in step 2. A name is a token once it is looked up, so everything after
  // step 3 sees "token".
  const [pick, setPick] = useState<Kind | "ens" | null>(prefill ? (prefill.ens !== null ? (chain === ENS_CHAIN ? "ens" : null) : "token") : null);
  const kind: Kind | null = pick === "ens" ? "token" : pick;
  const [ensText, setEnsText] = useState(prefill?.ens ?? "");
  const [ens, setEns] = useState<EnsTarget | null>(null);
  const [ensLooking, setEnsLooking] = useState(false);
  const [ensFailed, setEnsFailed] = useState(false);
  // A name picked from the list is looked up at once; a typed one waits for the typing to stop.
  const ensPicked = useRef(false);
  const [address, setAddress] = useState(prefill?.address ?? "");
  const [tokenIdText, setTokenIdText] = useState(prefill?.tokenId ?? "");
  const [facts, setFacts] = useState<Facts | null>(null);
  const [probing, setProbing] = useState(false);
  const [standard, setStandard] = useState<number | null>(null);
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [ubid, setUbid] = useState<Hex | null>(null);
  // A link in is a holder joining a collection's agents, and those are registered: start there.
  const [mode, setMode] = useState<Mode>(prefill ? "register" : "claim");
  const [uri, setUri] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Hex | null>(null);

  const adapter = adapterOf(overview, chain);
  const bound: Address | null = kind === "eoa" ? (signer?.address ?? null) : isAddress(address) ? (address.toLowerCase() as Address) : null;
  const tokenId: bigint | null = kind === "token" ? (/^\d+$/.test(tokenIdText) ? BigInt(tokenIdText) : null) : kind ? 0n : null;
  const coordsReady = !!kind && !!bound && tokenId !== null;
  const named = pick === "ens" && ens?.kind === "bindable" ? ens : null;
  // A name is being looked up and what's on screen is still the last one's: shown dimmed, not usable.
  const settling = pick === "ens" && (ensLooking || probing);

  // Step 3 for a name: look it up once the typing stops, and fill in the token it stands for.
  useEffect(() => {
    if (pick !== "ens") return;
    setEnsFailed(false);
    const clear = () => {
      setEns(null);
      setAddress("");
      setTokenIdText("");
    };
    const typed = ensText.trim();
    if (!typed) {
      clear();
      setEnsLooking(false);
      return;
    }
    let cancelled = false;
    const wait = ensPicked.current ? 0 : 400;
    ensPicked.current = false;
    // The name on screen stays there, dimmed (`settling`), until this one's answer is in. Clearing
    // it first blanked every step below and drew them again, on each pick.
    setEnsLooking(true);
    const timer = setTimeout(() => {
      resolveEnsName(typed)
        .then((t) => {
          if (cancelled) return;
          setEns(t);
          if (t.kind !== "bindable") {
            setAddress("");
            setTokenIdText("");
            return;
          }
          setAddress(t.contract);
          setTokenIdText(t.tokenId.toString());
          setMode("register");
          // The name's own manifest, unless something else has been typed there.
          setUri((u) => (u.trim() === "" || u.includes("/api/manifest/") ? ensManifestUrl(t.contract, t.tokenId) : u));
        })
        .catch(() => {
          if (cancelled) return;
          clear();
          setEnsFailed(true);
        })
        .finally(() => !cancelled && setEnsLooking(false));
    }, wait);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pick, ensText]);

  // Step 2 settled: gather the facts and let the probe suggest a standard.
  useEffect(() => {
    // One name swapped for another: the steps below stay as they are, dimmed, until the new facts are in.
    const swapping = pick === "ens" && coordsReady;
    if (!swapping) {
      setFacts(null);
      setStandard(null);
    }
    setAuthorized(null);
    setUbid(null);
    setDone(null);
    if (!coordsReady || !bound || tokenId === null) return;
    let cancelled = false;
    setProbing(true);
    gatherFacts(chain, kind!, bound, tokenId, signer?.address ?? null, () =>
      adapter ? canSend(signer, chain, adapter, adapterAbi, "counterfactualRegister", [5, bound, 0n, "preflight"]) : Promise.resolve(false))
      .then((f) => {
        if (cancelled) return;
        setFacts(f);
        // The link's standard holds for the link's contract, whichever of its tokens this is.
        const linked = kind === "token" && prefill?.standard != null && bound === prefill.address ? prefill.standard : null;
        // A name's standard is settled by where the name lives, not probed.
        setStandard(named && bound === named.contract ? named.standard : linked ?? suggest(kind!, f, signer?.address ?? null).standard);
      })
      .catch(() => {
        if (cancelled) return;
        setFacts(null);
        setStandard(null);
      })
      .finally(() => !cancelled && setProbing(false));
    return () => {
      cancelled = true;
    };
  }, [kind, bound, tokenId, signer?.address, adapter, named?.standard]);

  // Step 3 settled: the UBID for these exact coordinates, and whether you would pass the
  // contract's own check - by simulating the real call, not by re-implementing the rule.
  useEffect(() => {
    setAuthorized(null);
    setUbid(null);
    if (!adapter || standard === null || !bound || tokenId === null) return;
    let cancelled = false;
    const args = [standard, bound, tokenId] as const;
    Promise.all([
      clientFor(chain).readContract({ address: adapter, abi: adapterAbi, functionName: "hashBinding", args: [...args] }).catch(() => null),
      canSend(signer, chain, adapter, adapterAbi, "counterfactualRegister", [...args, "preflight"]),
    ]).then(([h, ok]) => {
      if (cancelled) return;
      setUbid((h as Hex | null) ?? null);
      setAuthorized(ok);
    });
    return () => {
      cancelled = true;
    };
  }, [adapter, standard, bound, tokenId, signer?.address]);

  // The identities already at these coordinates, from the indexer. The same coordinates under a
  // different standard are a different identity - say so before anyone makes a second one by
  // accident - and the same standard means this one already exists.
  const { data: atCoords } = useLive(
    () => (bound && tokenId !== null ? api.identities({ bound, tokenId: tokenId.toString(), limit: 50, chain: [chain] }) : null),
    [bound, tokenId?.toString(), chain],
  );
  const siblings = useMemo(() => (atCoords?.items ?? []).filter((i) => i.standard !== standard), [atCoords, standard]);
  const existing = useMemo(() => (atCoords?.items ?? []).find((i) => i.ubid === ubid) ?? null, [atCoords, ubid]);

  if (!adapter) return <Spinner />;

  const choose = (next: Kind | "ens") => {
    if (next === pick) return;
    // Coordinates typed for one kind of thing mean nothing for another.
    setAddress("");
    setTokenIdText("");
    setEns(null);
    setPick(next);
  };

  // An agent already minted for these coordinates: a second register would mint another.
  const alreadyMinted = !!existing && existing.agentIds.length > 0;
  const effectiveMode: Mode = alreadyMinted ? "claim" : mode;

  if (done) {
    return (
      <div className="step-block fade-in">
        <h2 className="h-section">Identity {mode === "claim" ? "claimed" : "registered"}</h2>
        <p className="page-sub">This UBID is the agents's permanent identifier.</p>
        <div className="card">
          <div className="section-label">UBID</div>
          <Ubid value={done} />
        </div>
        {named && (
          <div style={{ marginTop: 22 }}>
            <h2 className="h-section">Describe the agent</h2>
            <p className="page-sub">Its details are kept in {named.name}'s own records, so they stay with the name. You can do this later from the profile.</p>
            <div className="card">
              {effectiveMode === "register" && !existing?.agentId
                ? <p className="hint" style={{ margin: 0 }}><Spinner /> waiting for the registration to show up…</p>
                : <EnsRecords name={named.name} version={named.version} registry={named.contract} agentId={existing?.agentId ?? null} />}
            </div>
          </div>
        )}
        <div className="row" style={{ marginTop: 14 }}>
          <button className="btn btn-primary" onClick={() => navigate(`/identity/${done}`)}>Open profile</button>
          <button className="btn btn-ghost" onClick={() => { setDone(null); setPick(null); setEnsText(""); setEns(null); setAddress(""); setTokenIdText(""); setUri(""); }}>Create another</button>
        </div>
      </div>
    );
  }


  const info = standard !== null ? BY_STANDARD[standard] : null;
  const contractAsItself = kind === "contract" && standard === 5;

  return (
    <>
      <Step n={2} title="What are you registering?">
        {!signer && (
          <p className="callout callout-warn" style={{ marginBottom: 12 }}>
            <b>No wallet connected.</b> You can look things up, but the authority check and the claim need the wallet that will sign. Connect one at the top right.
          </p>
        )}
        <Choice selected={pick === "token"} onClick={() => choose("token")} title="A token I hold" sub="An NFT or a token ID. The identity travels with the token." />
        {chain === ENS_CHAIN && <Choice selected={pick === "ens"} onClick={() => choose("ens")} title="An ENS name" sub="A .eth name you own. The identity travels with the name." />}
        <Choice
          selected={kind === "eoa"}
          onClick={() => choose("eoa")}
          disabled={!signer}
          title={signer ? "My own address" : "My own address (connect a wallet first)"}
          sub={signer ? (<>Your connected wallet, <b>{signer.address}</b> becomes the agent.</>) : "Your wallet itself becomes the agent."}
        />
        <Choice selected={kind === "contract"} onClick={() => choose("contract")} title="A contract" sub="Controlled by its owner, its admins, or the contract itself." />
      </Step>

      {pick === "ens" && (
        <Step n={3} title="Which name?">
          {signer && <EnsNames owner={signer.address} picked={ensText.trim().toLowerCase()} onPick={(name) => { ensPicked.current = name !== ensText.trim().toLowerCase(); setEnsText(name); }} />}
          <div className="field">
            <label>{signer ? "Or type a name" : "ENS name"}</label>
            <input className="input" placeholder="myagent.eth" value={ensText} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setEnsText(e.target.value)} />
          </div>
          {ensFailed && <p className="hint" style={{ margin: "10px 0 0", color: "var(--danger)" }}>Couldn't look that name up just now. Change the name or try again in a moment.</p>}
          {ens && <div className={settling ? "settling" : undefined}><EnsNote ens={ens} /></div>}
          {settling && !(ens && facts) && <p className="hint" style={{ margin: "10px 0 0" }}><Spinner /> looking the name up…</p>}
        </Step>
      )}

      {kind && kind !== "eoa" && pick !== "ens" && (
        <Step n={3} title={kind === "token" ? "Which token?" : "Which contract?"}>
          <div className="field">
            <label>{kind === "token" ? "Token contract" : "Contract address"}</label>
            <input className="input mono" placeholder="0x…" value={address} onChange={(e) => setAddress(e.target.value.trim())} />
          </div>
          {kind === "token" && (
            <div className="field">
              <label>Token id</label>
              <input className="input mono" placeholder="7" value={tokenIdText} onChange={(e) => setTokenIdText(e.target.value.trim())} />
            </div>
          )}
          {probing && <p className="hint" style={{ margin: "10px 0 0" }}><Spinner /> reading the contract…</p>}
          {facts && !facts.hasCode && <p className="hint" style={{ margin: "10px 0 0", color: "var(--danger)" }}>No contract at this address on this network.</p>}
          {facts?.name && <p className="hint" style={{ margin: "10px 0 0" }}>Found <b>{facts.name}</b>.</p>}
        </Step>
      )}

      {kind && facts && standard !== null && info && (kind === "eoa" || facts.hasCode) && (
        <Step n={kind === "eoa" ? 3 : 4} title="Who controls it?" settling={settling}>
          <p className="t2 small" style={{ margin: "0 0 10px" }}>
            The token standard is part of the Universal Binding Identifier. Pick the one that
            describes this {kind === "token" ? "token" : kind === "eoa" ? "address" : "contract"}.
          </p>
          <div className="row wrap" style={{ gap: 10 }}>
            <select className="select" style={{ width: "auto", maxWidth: "100%" }} value={standard} disabled={OFFERED[kind].length === 1 || !!named} onChange={(e) => setStandard(Number(e.target.value))}>
              {OFFERED[kind].map((s) => (
                <option key={s} value={s}>{BY_STANDARD[s].name} - {kind === "eoa" && s === 5 ? "the address itself" : BY_STANDARD[s].short}</option>
              ))}
            </select>
          </div>

          <dl className="kv" style={{ marginTop: 20 }}>
            <dt><Tip tip="The contract's own check, run here first: would counterfactualRegister succeed from your address right now? Wallets the owner has authorised on delegate.xyz pass here because this is the real call, simulated.">Authority</Tip></dt>
            <dd>
              {!signer ? <span className="row"><Badge tone="outline">connect a wallet to check</Badge></span>
                : authorized === null ? <Spinner /> : authorized
                ? <span className="row"><Badge tone="ok">you pass</Badge><span className="t2 small">{authorityDetail(kind, standard, facts, signer?.address ?? null, true)}</span></span>
                : <span className="row"><Badge tone="danger">you don't pass</Badge><span className="t2 small">{authorityDetail(kind, standard, facts, signer?.address ?? null, false)}</span></span>}
            </dd>
            <dt><Tip tip="The identity's permanent name - a hash the live contract computes from the standard, the address and the token id. Same whether you claim now or register fully later.">UBID</Tip></dt>
            <dd>{ubid ? <Ubid value={ubid} /> : "-"}</dd>
          </dl>

          {existing && (
            <p className="callout callout-ok" style={{ marginTop: 12 }}>
              <b>This identity already exists.</b> {displayName(existing)} is {existing.agentIds.length ? "registered on-chain" : "claimed"} under exactly these
              coordinates. <button className="agent-link" onClick={() => navigate(`/identity/${existing.ubid}`)}>Open its profile</button>.{" "}
              {existing.agentIds.length
                ? "Claiming again restates the record. Registering again would mint a second ERC-8004 agent under the same UBID, so only claiming is offered below."
                : "Claiming again restates the record; registering now mints the ERC-8004 agent under the same UBID and keeps everything already attached."}
            </p>
          )}
          {siblings.length > 0 && (
            <p className="callout callout-warn" style={{ marginTop: 12 }}>
              <b>Same {kind === "token" ? "token" : "address"}, different rule.</b> An identity already exists for these coordinates as{" "}
              {siblings.map((s, i) => (
                <span key={s.ubid}>{i > 0 && ", "}<button className="agent-link" onClick={() => navigate(`/identity/${s.ubid}`)}>{BY_STANDARD[s.standard]?.name ?? s.standardName}</button></span>
              ))}. A different standard is a different UBID with its own reputation. Continue only if you mean to have two.
            </p>
          )}
        </Step>
      )}

      {signer && kind && facts && standard !== null && authorized !== null && ubid && (kind === "eoa" || facts.hasCode) && (
        authorized ? (
          <Step n={kind === "eoa" ? 4 : 5} title="Claim it" settling={settling}>
            <div className="seg" style={{ marginBottom: 12 }}>
              <button className={effectiveMode === "claim" ? "active" : ""} onClick={() => setMode("claim")}>Claim (counterfactual)</button>
              <button className={effectiveMode === "register" ? "active" : ""} disabled={alreadyMinted} title={alreadyMinted ? "Already registered - a second register would mint another agent" : undefined} onClick={() => setMode("register")}>Register (mint an ERC-8004 agent)</button>
            </div>
            <p className="hint" style={{ marginTop: 0 }}>
              {effectiveMode === "claim"
                ? "One cheap transaction; the identity lives in the event log."
                : "Mints a real ERC-8004 agent on the shared registry, bound to this agent."}
            </p>
            <div className="field">
              <label>Agent URI <span className="t3">(optional)</span></label>
              <input className="input" placeholder="ipfs://… or https://…/agent.json" value={uri} onChange={(e) => setUri(e.target.value)} />
              <span className="hint">Where the agent's card lives. Leave it empty if you don't have one yet; whoever holds authority can set it later.</span>
            </div>
            <div className="row" style={{ marginTop: 14 }}>
              <button
                className="btn btn-primary"
                disabled={busy || settling}
                onClick={async () => {
                  setBusy(true);
                  const fn = effectiveMode === "claim" ? "counterfactualRegister" : "register";
                  const r = await sendTx(signer, chain, adapter, adapterAbi, fn, [standard, bound, tokenId, uri.trim()]);
                  toast(r.ok ? r.message : revertReason(r.message));
                  if (r.ok) {
                    await settle(refresh, r);
                    setDone(ubid);
                  }
                  setBusy(false);
                }}
              >
                {busy ? <Spinner /> : effectiveMode === "claim" ? "Claim" : "Register"}
              </button>
              <span className="hint">Simulated first - a call that would fail never reaches your wallet.</span>
            </div>
          </Step>
        ) : contractAsItself ? (
          <ContractGuide n={5} chain={chain} adapter={adapter} contract={bound!} ubid={ubid} uri={uri} setUri={setUri} you={signer?.address ?? null} />
        ) : (
          <Step n={kind === "eoa" ? 4 : 5} title="Not from this wallet" settling={settling}>
            <p className="t2 small" style={{ margin: 0 }}>
              {kind === "contract"
                ? standard === 6
                  ? <>Connect as the contract's owner{facts.owner ? <> (<Addr value={facts.owner} n={8} />)</> : null}, or have the owner authorise your address to act for them on delegate.xyz. If the contract has no owner(), pick a different rule above.</>
                  : <>Connect as an address that holds the contract's DEFAULT_ADMIN_ROLE, or pick a different rule above.</>
                : facts.ownerOf
                  ? <>Connect as the token's owner (<Addr value={facts.ownerOf} n={8} />), or have the owner authorise your address to act for them on delegate.xyz.</>
                  : standard === 1 || standard === 2
                    ? <>Hold a balance of this id from the connected wallet, or pick a different rule above.</>
                    : <>This token has no owner right now - it doesn't exist yet, or it was burned. While that's true only the collection contract can claim it. If you're writing that contract, the "I'm writing a contract" path above shows how. If this is really a balance token, pick that rule above.</>}
            </p>
          </Step>
        )
      )}
    </>
  );
}

/** What the lookup found, in the user's terms: what will be bound, and what to know before binding it. */
/** The connected wallet's .eth names, to pick from. Typing one is always there underneath. */
function EnsNames({ owner, picked, onPick }: { owner: Address; picked: string; onPick: (name: string) => void }) {
  const [found, setFound] = useState<{ names: OwnedEnsName[]; more: boolean } | "failed" | null>(null);
  useEffect(() => {
    let cancelled = false;
    setFound(null);
    ownedEnsNames(owner)
      .then((r) => !cancelled && setFound(r))
      .catch(() => !cancelled && setFound("failed"));
    return () => {
      cancelled = true;
    };
  }, [owner]);

  if (!found) return <p className="hint" style={{ margin: "0 0 14px" }}><Spinner /> finding your names…</p>;
  if (found === "failed") return <Empty kind="offline" height={120}>Couldn&apos;t load your names. Type one below.</Empty>;
  if (found.names.length === 0) return <Empty height={120}>This wallet holds no .eth names.</Empty>;
  return (
    <div className="field">
      <label>Your names</label>
      <div className="name-list">
        {found.names.map((n) => (
          <button key={n.name} className={`name-row ${n.name === picked ? "selected" : ""}`} onClick={() => onPick(n.name)}>
            <span className="name-row-name">{n.name}</span>
            {n.where ? <Badge>{n.where}</Badge> : <Badge tone="warn">No token</Badge>}
          </button>
        ))}
      </div>
      {found.more && <p className="hint" style={{ margin: "6px 0 0" }}>That's the first {found.names.length}. If yours isn't here, type it below.</p>}
    </div>
  );
}

function EnsNote({ ens }: { ens: EnsTarget }) {
  if (ens.kind === "invalid") return <p className="hint" style={{ margin: "10px 0 0", color: "var(--danger)" }}>{ens.reason}</p>;
  const app = <a className="agent-link" href={ensAppUrl(ens.name)} target="_blank" rel="noopener noreferrer">the ENS app</a>;
  if (ens.kind === "unregistered" && !ens.lapsed && ens.name.split(".").length > 2) {
    return (
      <p className="callout" style={{ marginTop: 12 }}>
        <b>{ens.name} isn't a name on Ethereum.</b> If it's an off-chain subname, it has no token, so there's nothing to bind. Otherwise create it in {app}, then come back.
      </p>
    );
  }
  if (ens.kind === "unregistered") {
    return (
      <p className="callout" style={{ marginTop: 12 }}>
        <b>{ens.name} {ens.lapsed ? "has expired" : "isn't registered"}.</b> {ens.lapsed ? "Nobody owns it right now, so there's nothing to bind. Renew or register it in" : "Register it in"} {app}, then come back.
      </p>
    );
  }
  if (ens.kind === "unbindable") {
    return (
      <p className="callout callout-warn" style={{ marginTop: 12 }}>
        <b>{ens.name} can't be bound.</b> It's an unwrapped subname on ENSv1: an entry in the old registry, with no token behind it, and an identity needs a token to travel with. Migrate the parent name to ENSv2 in {app} and create the subname there, then come back.
      </p>
    );
  }
  const where = ens.version === 2 ? "ENSv2" : ens.wrapped ? "ENSv1, wrapped" : "ENSv1";
  return (
    <>
      <p className="hint" style={{ margin: "10px 0 0" }}>Found <b>{ens.name}</b> on {where}, owned by <Addr value={ens.owner} n={8} />.</p>
      {ens.version === 1 ? (
        <p className="callout callout-warn" style={{ marginTop: 12 }}>
          <b>Migrate this name to ENSv2 first.</b> Migrating locks the name's old token away for good. An agent bound to that token is left with nobody in control, and it can't be moved to the new one. Migrate in {app}, then bind the name here. You can bind it as it is, but only if you never plan to migrate.
        </p>
      ) : (
        <p className="callout callout-danger" style={{ marginTop: 12 }}>
          <b>Orphan risk.</b> In ENSv2 changing who has permissions on the name gives it a new token ID - its agent registration will be lost. Selling or transferring the name is fine - the agent goes with it.
        </p>
      )}
    </>
  );
}

type Plan = "mint" | "self" | "controlled";

/** Steps 2 and 3 for someone writing a contract: what it will do, then the code for that. */
function DeveloperFlow({ chain }: { chain: NetworkId }) {
  const { signer, overview } = useApp();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [uri, setUri] = useState("");
  const adapter = adapterOf(overview, chain);
  if (!adapter) return <Spinner />;
  return (
    <>
      <Step n={2} title="What will the contract do?">
        <Choice selected={plan === "mint"} onClick={() => setPlan("mint")} title="Mint tokens that each get an identity" sub="An NFT collection whose every token is an agent. The identity exists before the first owner does." />
        <Choice selected={plan === "self"} onClick={() => setPlan("self")} title="Be an agent itself" sub="The contract is the agent. It claims and manages its own identity." />
        <Choice selected={plan === "controlled"} onClick={() => setPlan("controlled")} title="Be controlled by its owner or admins" sub="The contract is the subject; a person claims for it. Usually no new code at all." />
      </Step>
      {plan === "mint" && <MintGuide n={3} adapter={adapter} />}
      {plan === "self" && <ContractGuide n={3} chain={chain} adapter={adapter} contract={null} ubid={null} uri={uri} setUri={setUri} you={signer?.address ?? null} title="Give the contract a voice" />}
      {plan === "controlled" && <ControlledGuide n={3} />}
    </>
  );
}

/**
 * The mint-time pattern. The adapter lets a token contract act for one of its own tokens while
 * ownerOf reverts or returns zero, so a collection that claims inside mint(), before _mint,
 * gives every token an identity that the first owner then inherits.
 */
function MintGuide({ n, adapter }: { n: number; adapter: Address }) {
  const [standard, setStandard] = useState<0 | 3 | 4>(0);
  const [full, setFull] = useState(false);
  const name = BY_STANDARD[standard].name;
  const call = full ? "register" : "counterfactualRegister";
  const code = `interface IAdapter8004 {
    function ${call}(uint8 standard, address boundAddress, uint256 tokenId, string calldata agentURI)
        external returns (${full ? "uint256 agentId" : "bytes32 ubid"});
    function hashBinding(uint8 standard, address boundAddress, uint256 tokenId) external view returns (bytes32);
}

contract AgentCollection is ${standard === 0 ? "ERC721" : standard === 3 ? "ERC1155 /* with ownerOf */" : "ERC6909 /* with ownerOf */"} {
    IAdapter8004 public constant ADAPTER = IAdapter8004(${adapter});
    uint8 private constant STANDARD = ${standard}; // ${name}

    function mint(address to, uint256 tokenId, string calldata agentURI) external {
        // ownerOf(tokenId) still reverts here, so this contract may speak for the token.
        ADAPTER.${call}(STANDARD, address(this), tokenId, agentURI);
        _${standard === 0 ? "safeMint(to, tokenId)" : "mint(to, tokenId, 1, \"\")"};
        // From here on, only the holder (or a wallet they authorised via delegate.xyz) controls the identity.
    }

    // The UBID is known before the token exists - put it in the token's metadata if you like.
    function ubidOf(uint256 tokenId) external view returns (bytes32) {
        return ADAPTER.hashBinding(STANDARD, address(this), tokenId);
    }
}`;
  return (
    <Step n={n} title="Claim inside mint, before the token exists">
      <p className="t2 small" style={{ margin: "0 0 10px" }}>Every token gets its identity in the same transaction that mints it.</p>
      <div className="guide-label">What the adapter allows</div>
      <ul className="guide-list">
        <li>A token contract may act for one of its own tokens while <span className="mono">ownerOf(tokenId)</span> reverts or returns zero.</li>
        <li>After the mint, only the holder controls it, or a wallet the holder has authorised via delegate.xyz. The collection does not.</li>
      </ul>
      <div className="guide-label">What you do</div>
      <ol className="guide-list">
        <li>Pick the token standard and whether each mint claims or fully registers.</li>
        <li>Call the adapter inside <span className="mono">mint()</span>, before <span className="mono">_mint</span>, as in the code below.</li>
      </ol>
      <div className="field-grid">
        <div className="field">
          <label>Token standard</label>
          <select className="select" value={standard} onChange={(e) => setStandard(Number(e.target.value) as 0 | 3 | 4)}>
            <option value={0}>ERC721</option>
            <option value={3}>ERC1155F - ERC-1155 with ownerOf</option>
            <option value={4}>ERC6909F - ERC-6909 with ownerOf</option>
          </select>
        </div>
        <div className="field">
          <label>Per token</label>
          <select className="select" value={full ? "register" : "claim"} onChange={(e) => setFull(e.target.value === "register")}>
            <option value="claim">Counterfactual claim (event only, cheap)</option>
            <option value="register">Register (mints an ERC-8004 agent)</option>
          </select>
        </div>
      </div>
      <CodeBlock code={code} />
    </Step>
  );
}

/** Ownable or AccessControl is all the contract needs; the claim itself is a wallet transaction. */
function ControlledGuide({ n }: { n: number }) {
  const code = `import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

// owner() is the whole requirement for CONTRACT_OWNABLE: whoever it returns can claim and
// manage the identity from their wallet - here, on the "I'll sign a transaction here" path.
contract MyThing is Ownable {
    constructor() Ownable(msg.sender) {}
}

// Or AccessControl: holders of DEFAULT_ADMIN_ROLE control a CONTRACT_ADMIN identity.`;
  return (
    <Step n={n} title="No new code">
      <p className="t2 small" style={{ margin: "0 0 10px" }}>The contract is the subject.</p>
      <div className="guide-label">What the adapter checks</div>
      <ul className="guide-list">
        <li><b>CONTRACT_OWNABLE</b> - the caller is whatever <span className="mono">owner()</span> returns, or a wallet that owner has authorised to act for them.</li>
        <li><b>CONTRACT_ADMIN</b> - the caller holds AccessControl's <span className="mono">DEFAULT_ADMIN_ROLE</span>.</li>
      </ul>
      <div className="guide-label">What you do</div>
      <ol className="guide-list">
        <li>Make sure the contract implements OpenZeppelin's Ownable or AccessControl module.</li>
        <li>Deploy your contract.</li>
        <li>Connect as the owner, authorised delegate, or admin, and choose "I'll sign a transaction here" above.</li>
        <li>Select "A contract", and paste the contract's address.</li>
      </ol>
      <p className="hint" style={{ margin: "22px 0 8px" }}>The simplest version looks like this:</p>
      <CodeBlock code={code} />
      <p className="hint" style={{ margin: "10px 0 0" }}>
        The owner can also authorise another wallet to act for them, so a hot wallet manages the identity while a cold wallet or multisig keeps the contract. That is done on delegate.xyz, a public registry the adapter reads.
      </p>
    </Step>
  );
}

function authorityDetail(kind: Kind, standard: number, f: Facts, you: Address | null, pass: boolean): string {
  if (kind === "eoa") return "an ACCOUNT identity authorises exactly its own address, and you are it";
  if (standard === 6) return f.owner ? `owner() is ${shortHex(f.owner, 10)}${f.owner === you ? ", your address" : ""}` : "the contract does not answer owner()";
  if (standard === 7) return f.isAdmin ? "your address holds DEFAULT_ADMIN_ROLE" : "your address does not hold DEFAULT_ADMIN_ROLE";
  if (standard === 5) return pass ? "the contract has authorised your wallet on delegate.xyz" : "only the contract itself passes, or a wallet the contract has authorised on delegate.xyz";
  if (standard === 1 || standard === 2) return f.balance !== null ? `your balance of this id is ${f.balance}` : "the contract does not answer balanceOf for this id";
  return f.ownerOf ? `ownerOf is ${shortHex(f.ownerOf, 10)}${f.ownerOf === you ? ", your address" : pass ? ", who has authorised your wallet on delegate.xyz" : ""}` : "ownerOf reverts for this id";
}

/**
 * A contract bound as itself has to make the calls: the adapter checks msg.sender against the
 * bound address and nothing else. So this step is instructions, not a button - the code to add,
 * or the exact call to send from a contract that can already execute arbitrary calls.
 */
function ContractGuide({ n, chain, adapter, contract: known, ubid: knownUbid, uri, setUri, you, title }: { n: number; chain: NetworkId; adapter: Address; contract: Address | null; ubid: Hex | null; uri: string; setUri: (v: string) => void; you: Address | null; title?: string }) {
  const { navigate } = useApp();
  const [route, setRoute] = useState<"execute" | "code" | "delegate">(known ? "execute" : "code");
  // On the developer path the contract may not be deployed yet; an address typed here unlocks
  // the exact calldata and the UBID it will get.
  const [typed, setTyped] = useState("");
  const [typedUbid, setTypedUbid] = useState<Hex | null>(null);
  const contract: Address | null = known ?? (isAddress(typed) ? (typed.toLowerCase() as Address) : null);
  const ubid = knownUbid ?? typedUbid;
  useEffect(() => {
    setTypedUbid(null);
    if (known || !contract) return;
    let cancelled = false;
    clientFor(chain).readContract({ address: adapter, abi: adapterAbi, functionName: "hashBinding", args: [5, contract, 0n] })
      .then((h: unknown) => !cancelled && setTypedUbid(h as Hex))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [known, contract, adapter, chain]);
  const agentURI = uri.trim() || "ipfs://…/agent.json";
  const target = contract ?? ZERO_ADDRESS;
  const registerData = encodeFunctionData({ abi: adapterAbi, functionName: "counterfactualRegister", args: [5, target, 0n, agentURI] });
  const walletData = encodeFunctionData({ abi: adapterAbi, functionName: "counterfactualSetAgentWalletAndUBID", args: [5, target, 0n] });

  const solidity = `interface IAdapter8004 {
    function counterfactualRegister(uint8 standard, address boundAddress, uint256 tokenId, string calldata agentURI)
        external returns (bytes32 ubid);
    function counterfactualSetAgentURI(uint8 standard, address boundAddress, uint256 tokenId, string calldata newURI)
        external returns (bytes32 ubid);
    function counterfactualSetAgentWalletAndUBID(uint8 standard, address boundAddress, uint256 tokenId)
        external returns (bytes32 ubid);
}

contract MyAgent {
    IAdapter8004 public constant ADAPTER = IAdapter8004(${adapter});
    uint8 private constant ACCOUNT = 5; // the contract itself is the controller

    // Gate these the way you gate any admin action on your contract.
    function registerIdentity(string calldata agentURI) external /* onlyOwner */ {
        ADAPTER.counterfactualRegister(ACCOUNT, address(this), 0, agentURI);
    }

    // Optional: name this contract as its own operating wallet - one call, verified both ways.
    function linkOwnWallet() external /* onlyOwner */ {
        ADAPTER.counterfactualSetAgentWalletAndUBID(ACCOUNT, address(this), 0);
    }
}`;

  const delegateNote = `// From the contract, on the delegate.xyz registry (0x00000000000000447e69651d841bD8D104Bed493):
delegateAll(${you ?? "<your wallet>"}, keccak256("adapter8004.manage"), true)`;

  return (
    <Step n={n} title={title ?? "The contract has to speak for itself"}>
      <p className="t2 small" style={{ margin: "0 0 10px" }}>The contract is the agent, so the contract has to make the calls.</p>
      <div className="guide-label">What the adapter checks</div>
      <ul className="guide-list">
        <li>Bound as <b>ACCOUNT</b>, the identity is controlled by the address itself: the caller must <i>be</i> the contract.</li>
        <li>No wallet can do this on its behalf, unless the contract has first authorised that wallet to act for it on delegate.xyz, a public registry the adapter reads.</li>
        <li>The token ID is always 0 for ACCOUNT.</li>
      </ul>
      <div className="guide-label">Three ways to make the call</div>
      <ul className="guide-list">
        <li><b>Add code to your contract</b> - a function that calls the adapter, gated like your other admin actions.</li>
        <li><b>It can execute calls</b> - a Safe, a smart wallet, or any contract with an execute function sends the prebuilt call.</li>
        <li><b>Delegate to my wallet</b> - the contract authorises your wallet to act on its behalf.</li>
      </ul>
      <div className="row" style={{ justifyContent: "center", margin: "22px 0 14px" }}>
        <div className="seg">
          <button className={route === "code" ? "active" : ""} onClick={() => setRoute("code")}>Add code</button>
          <button className={route === "execute" ? "active" : ""} onClick={() => setRoute("execute")}>It can execute calls</button>
          <button className={route === "delegate" ? "active" : ""} onClick={() => setRoute("delegate")}>Delegate to my wallet</button>
        </div>
      </div>

      {route === "execute" && (
        <>
          <ol className="guide-list">
            <li>Enter the {known ? "" : "contract's address and the "}agent URI; the URI is encoded into the register call.</li>
            <li>From your contract call the adapter, with value 0, and data as shown.</li>
            <li>Optionally execute the second transaction, which names the contract as its own operating wallet.</li>
          </ol>
          {!known && (
            <div className="field">
              <label>Contract address <span className="t3">(the calls are built for this address)</span></label>
              <input className="input mono" placeholder="0x…" value={typed} onChange={(e) => setTyped(e.target.value.trim())} />
              {typed && !isAddress(typed) && <span className="hint" style={{ color: "var(--danger)" }}>That's not an address.</span>}
            </div>
          )}
          <div className="field">
            <label>Agent URI <span className="t3">(encoded into the register call below)</span></label>
            <input className="input" placeholder="ipfs://… or https://…/agent.json" value={uri} onChange={(e) => setUri(e.target.value)} />
          </div>
          {contract ? (
            <>
              <CallBlock label="1. Register" to={adapter} data={registerData} />
              <CallBlock label="2. Link its wallet (optional)" to={adapter} data={walletData} />
            </>
          ) : (
            <p className="hint" style={{ margin: 0 }}>Enter the contract's address to see the exact calls.</p>
          )}
        </>
      )}
      {route === "code" && (
        <>
          <ol className="guide-list">
            <li>Add a function that calls the adapter, gated the way your contract gates admin actions.</li>
            <li>Deploy, then call it once specifying your agent URI.</li>
            <li>Optionally call the second function so the contract is set as its own operating wallet.</li>
          </ol>
          <CodeBlock code={solidity} />
        </>
      )}
      {route === "delegate" && (
        <>
          <ol className="guide-list">
            <li>From the contract, call the delegate.xyz registry as below. It records that your wallet may act on behalf of your contract.</li>
            <li>Come back here with that wallet connected and choose <b>I'll sign a transaction here</b>, then <b>A contract</b>, and paste the contract's address.</li>
          </ol>
          <CodeBlock code={delegateNote} />
        </>
      )}
    </Step>
  );
}

function CallBlock({ label, to, data }: { label: string; to: Address; data: Hex }) {
  return (
    <div className="callblock">
      <div className="row spread"><span className="section-label" style={{ margin: 0 }}>{label}</span><CopyButton text={data} /></div>
      <dl className="kv small" style={{ marginTop: 6 }}>
        <dt>to</dt><dd className="mono">{to}</dd>
        <dt>value</dt><dd className="mono">0</dd>
        <dt>data</dt><dd className="mono" style={{ overflowWrap: "anywhere" }}>{data}</dd>
      </dl>
    </div>
  );
}

/** One numbered step. Steps appear as the previous one settles, so the page reads top to bottom. */
function Step({ n, title, children, settling }: { n: number; title: string; children: ReactNode; settling?: boolean }) {
  return (
    <div className={`step-block fade-in ${settling ? "settling" : ""}`}>
      <div className="step-head"><span className="step-num">{n}</span><h2 className="h-section" style={{ margin: 0 }}>{title}</h2></div>
      <div className="card">{children}</div>
    </div>
  );
}

function Choice({ selected, onClick, title, sub, disabled }: { selected: boolean; onClick: () => void; title: string; sub: ReactNode; disabled?: boolean }) {
  return (
    <button className={`choice ${selected ? "selected" : ""}`} onClick={onClick} disabled={disabled}>
      <div className="c-title">{title}</div>
      <div className="c-sub">{sub}</div>
    </button>
  );
}
