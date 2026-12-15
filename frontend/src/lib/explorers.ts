// Network registry + explorer link builders + parsing existing links.
// Networks required on day one: TRON, BSC, ARBITRUM, BASE, POLYGON, ETH.

export type Network =
  | "ETH"
  | "BSC"
  | "POLYGON"
  | "ARBITRUM"
  | "BASE"
  | "TON"
  | "TRON"
  | "SOLANA"
  | "UNKNOWN";

interface ExplorerDef {
  name: string;
  host: string; // canonical explorer domain
  addr: (a: string) => string;
  tx: (h: string) => string;
  color: string;
}

export const EXPLORERS: Record<Exclude<Network, "UNKNOWN">, ExplorerDef> = {
  ETH: {
    name: "Etherscan",
    host: "etherscan.io",
    addr: (a) => `https://etherscan.io/address/${a}`,
    tx: (h) => `https://etherscan.io/tx/${h}`,
    color: "#627eea",
  },
  BSC: {
    name: "BscScan",
    host: "bscscan.com",
    addr: (a) => `https://bscscan.com/address/${a}`,
    tx: (h) => `https://bscscan.com/tx/${h}`,
    color: "#f0b90b",
  },
  POLYGON: {
    name: "PolygonScan",
    host: "polygonscan.com",
    addr: (a) => `https://polygonscan.com/address/${a}`,
    tx: (h) => `https://polygonscan.com/tx/${h}`,
    color: "#8247e5",
  },
  ARBITRUM: {
    name: "Arbiscan",
    host: "arbiscan.io",
    addr: (a) => `https://arbiscan.io/address/${a}`,
    tx: (h) => `https://arbiscan.io/tx/${h}`,
    color: "#28a0f0",
  },
  BASE: {
    name: "BaseScan",
    host: "basescan.org",
    addr: (a) => `https://basescan.org/address/${a}`,
    tx: (h) => `https://basescan.org/tx/${h}`,
    color: "#0052ff",
  },
  TON: {
    name: "Tonviewer", host: "tonviewer.com", color: "#30A1F5",
    addr: a => "https://tonviewer.com/" + a,
    tx: h => "https://tonviewer.com/transaction/" + h,
  },
  TRON: {
    name: "Tronscan",
    host: "tronscan.org",
    addr: (a) => `https://tronscan.org/#/address/${a}`,
    tx: (h) => `https://tronscan.org/#/transaction/${h}`,
    color: "#ff060a",
  },
  SOLANA: {
    name: "Solscan",
    host: "solscan.io",
    addr: (a) => `https://solscan.io/account/${a}`,
    tx: (h) => `https://solscan.io/tx/${h}`,
    color: "#9945ff",
  },
};

export const ALL_NETWORKS: Network[] = [
  "TON",
  "TRON",
  "SOLANA",
  "BSC",
  "ARBITRUM",
  "BASE",
  "POLYGON",
  "ETH",
];

// Map many exchange/explorer spellings to our canonical network code.
const NETWORK_ALIASES: Record<string, Network> = {
  ton: "TON", gram: "TON", toncoin: "TON", "gram (ton)": "TON", "gram(ton)": "TON", "the open network": "TON",
  // TRON
  trx: "TRON", tron: "TRON", trc20: "TRON", trc: "TRON", "tron (trc20)": "TRON",
  // Ethereum
  eth: "ETH", ethereum: "ETH", erc20: "ETH", "eth (erc20)": "ETH", mainnet: "ETH",
  // BNB
  bsc: "BSC", bnb: "BSC", bep20: "BSC", "bnb smart chain": "BSC",
  "binance smart chain": "BSC", "bsc (bep20)": "BSC", bnbchain: "BSC",
  // Arbitrum
  arb: "ARBITRUM", arbitrum: "ARBITRUM", "arbitrum one": "ARBITRUM", arbitrumone: "ARBITRUM",
  // Base
  base: "BASE",
  // Polygon
  polygon: "POLYGON", matic: "POLYGON", pol: "POLYGON", "polygon pos": "POLYGON",
  // Solana
  sol: "SOLANA", solana: "SOLANA", "solana (sol)": "SOLANA",
};

export function normalizeNetwork(raw: unknown): Network {
  if (!raw) return "UNKNOWN";
  const k = String(raw).trim().toLowerCase();
  if (NETWORK_ALIASES[k]) return NETWORK_ALIASES[k];
  const upper = k.toUpperCase();
  return upper in EXPLORERS ? (upper as Network) : "UNKNOWN";
}

// Extra hostnames beyond the single canonical host in EXPLORERS.
const EXTRA_HOSTS: Array<[string, Network]> = [
  ["explorer.solana.com", "SOLANA"],
  ["solana.fm", "SOLANA"],
  ["solanabeach.io", "SOLANA"],
  ["xray.helius.xyz", "SOLANA"],
  ["solana.hashflow.com", "SOLANA"],
  ["tonscan.org", "TON"],
  ["tronscan.io", "TRON"],
  ["explorer.tron.network", "TRON"],
];

// Infer the network from a tx/address explorer URL by its domain.
export function networkFromUrl(url: string): Network {
  const u = url.toLowerCase();
  for (const [net, def] of Object.entries(EXPLORERS)) {
    if (u.includes(def.host)) return net as Network;
  }
  for (const [host, net] of EXTRA_HOSTS) {
    if (u.includes(host)) return net;
  }
  return "UNKNOWN";
}

// Pull a tx hash out of an explorer URL (handles /tx/, /transaction/, query).
export function hashFromUrl(url: string): string | null {
  if (networkFromUrl(url) === "TON") {
    const ref = parseExplorerUrl(url);
    return ref?.kind === "tx" ? ref.id : null;
  }
  const m = url.match(/(?:tx|transaction)[/=]([0-9a-zA-Z]+)/);
  if (m) return m[1];
  // tronscan style: /#/transaction/HASH already covered; fallback to last seg
  const seg = url.split(/[/?#=]/).filter(Boolean).pop();
  return seg && seg.length >= 16 ? seg : null;
}

function decodeTonBase64(s: string) {
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

export function tonHash(s: string): string | null {
  if (/^[a-f0-9]{64}$/i.test(s)) return s.toLowerCase();
  return /^[\w+/-]{43}=?$/.test(s) ? hex(decodeTonBase64(s)) : null;
}

// Both bounce modes identify the same account. Reject testnet tags and bad CRC16.
export function tonAddress(s: string): string | null {
  if (/^(0|-1):[a-f0-9]{64}$/i.test(s)) return s.toLowerCase();
  if (!/^[\w+/-]{48}$/.test(s)) return null;
  const bytes = decodeTonBase64(s);
  if (![17, 81].includes(bytes[0]) || ![0, 255].includes(bytes[1])) return null;
  let crc = 0;
  for (const byte of bytes.subarray(0, 34)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  if (crc !== bytes[34] * 256 + bytes[35]) return null;
  return (bytes[1] ? "-1:" : "0:") + hex(bytes.subarray(2, 34));
}

// Guess network from address/hash shape when nothing else is known.
export function networkFromAddress(addr: string): Network {
  if (tonAddress(addr)) return "TON";
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) return "TRON";
  if (/^0x[0-9a-fA-F]{40}$/.test(addr)) return "ETH"; // EVM; chain unknown -> default ETH
  // Solana: base58, 32-88 chars — covers both wallet addresses (32-44) and tx signatures (87-88)
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$|^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(addr)) return "SOLANA";
  return "UNKNOWN";
}

// Canonical key for de-duplication: lowercase EVM, keep TRON case-sensitive.
export function addrKey(addr: string): string {
  return addr.startsWith("0x") ? addr.toLowerCase() : addr;
}

// EVM-family networks share the same address space — one 0x address is the SAME
// account on all of them (and on chains we don't model: Optimism, Linea, …).
export const EVM_NETWORKS: Network[] = ["ETH", "BSC", "POLYGON", "ARBITRUM", "BASE"];

export function isEvmAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

// Canonical wallet-node id. EVM addresses are chain-agnostic → one node per
// address regardless of network (so the same actor on ETH+BSC is ONE node).
// Non-EVM (TRON/Solana) keep the network since their address formats differ.
export function walletNodeId(net: Network, address: string): string {
  if (net === "TON") address = tonAddress(address) ?? address;
  if (isEvmAddress(address)) return `W:EVM:${address.toLowerCase()}`;
  return `W:${net}:${addrKey(address)}`;
}

export function supportedNetwork(net: unknown): net is Exclude<Network, "UNKNOWN"> {
  return typeof net === "string" && Object.prototype.hasOwnProperty.call(EXPLORERS, net);
}

export function addressUrl(net: Network, addr: string): string | null {
  if (!supportedNetwork(net)) return null;
  return EXPLORERS[net].addr(addr);
}

export function txUrl(net: Network, hash: string): string | null {
  if (!supportedNetwork(net)) return null;
  return EXPLORERS[net].tx(hash);
}

export function networkColor(net: Network): string {
  return !supportedNetwork(net) ? "#6b7280" : EXPLORERS[net].color;
}

export function addressFromUrl(url: string): string | null {
  // Solscan uses /account/ADDR; other explorers use /address/ADDR
  const m = url.match(/(?:address|account)[/=]([0-9a-zA-Z]+)/);
  return m ? m[1] : null;
}

export interface ExplorerRef {
  kind: "tx" | "address";
  network: Network;
  id: string;
}

// Parse a pasted explorer link into {kind, network, id}.
export function parseExplorerUrl(url: string): ExplorerRef | null {
  const u = url.trim();
  if (!u) return null;
  let network = networkFromUrl(u);
  if (network === "TON") {
    const match = u.match(/^https?:\/\/(?:www\.)?(?:tonviewer\.com|tonscan\.org)\/(?:address\/)?([^?#]+?)\/?(?:[?#]|$)/i);
    if (!match) return null;
    const address = tonAddress(match[1]);
    if (address) return { kind: "address", network, id: address };
    const hash = tonHash(match[1].replace(/^(tx|transaction)\//, ""));
    return hash ? { kind: "tx", network, id: hash } : null;
  }
  if (/\/(tx|transaction)[/=]/i.test(u)) {
    const id = hashFromUrl(u);
    if (!id) return null;
    if (network === "UNKNOWN") network = networkFromAddress(id);
    return { kind: "tx", network, id };
  }
  if (/\/(?:address|account)[/=]/i.test(u)) {
    const id = addressFromUrl(u);
    if (!id) return null;
    if (network === "UNKNOWN") network = networkFromAddress(id);
    return { kind: "address", network, id };
  }
  return null;
}

// OKX Web3 explorer address page — the richest public source of entity tags
// ("Binance Hot Wallet", "FixedFloat. User"). It can't be queried server-side
// (device-risk check), so the app links there for the investigator to read the
// tag and save it to the shared label registry.
const OKX_SLUGS: Record<Exclude<Network, "UNKNOWN">, string> = {
  ETH: "ethereum", BSC: "bsc", POLYGON: "polygon", ARBITRUM: "arbitrum-one", BASE: "base", TON: "ton", TRON: "tron", SOLANA: "sol",
};
export function okxAddressUrl(net: Network, addr: string): string | null {
  if (!supportedNetwork(net)) return null;
  return `https://web3.okx.com/explorer/${OKX_SLUGS[net]}/${net === "SOLANA" ? "account" : "address"}/${addr}`;
}
