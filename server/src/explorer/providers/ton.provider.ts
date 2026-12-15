import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { TransferItem } from './evm.provider';

// Tether's published TON master, in raw form. Never identify USDT by ticker.
export const TON_USDT = '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe';
interface Metadata {
  metadata?: Record<string, { token_info?: {
    type: string; symbol?: string; name?: string; extra?: { decimals?: string };
  }[] }>;
}
interface JettonTransfer {
  jetton_master: string; amount: string; source: string; destination: string;
  transaction_hash: string; transaction_now: number; transaction_aborted: boolean;
}
interface Action {
  success: boolean; type: string;
  details: { asset: string; sender: string; receiver: string; amount: string };
}

function jetton(data: Metadata, master: string, units: string) {
  const contract = master.toLowerCase();
  const info = data.metadata?.[master]?.token_info?.find(t => t.type === 'jetton_masters');
  const usdt = contract === TON_USDT;
  const decimals = usdt ? 6 : Number(info?.extra?.decimals ?? 9);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255 || !/^\d+$/.test(units)) return null;
  const amount = Number(units) / 10 ** decimals;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return {
    contract, amount, asset: usdt ? 'USDT' : info?.symbol?.trim() || 'Jetton-' + contract.slice(2, 10),
    tokenName: usdt ? 'Tether USD' : info?.name,
  };
}

interface Message {
  source: string | null;
  destination: string | null;
  value: string | null;
}
interface Transaction {
  hash: string;
  now: number;
  in_msg: Message | null;
  out_msgs: Message[];
}

// TON records a transaction per account. Only internal messages carry GRAM.
function transfers(tx: Transaction): TransferItem[] {
  const items: TransferItem[] = [];
  for (const m of [tx.in_msg, ...tx.out_msgs]) {
    if (!m?.source || !m.destination || !m.value || !/^\d+$/.test(m.value) || Number(m.value) <= 0) continue;
    items.push({
      network: 'TON', asset: 'GRAM', source: 'toncenter',
      hash: Buffer.from(tx.hash, 'base64').toString('hex'),
      from: m.source.toLowerCase(), to: m.destination.toLowerCase(),
      amount: Number(m.value) / 1e9, timestamp: tx.now * 1000,
    });
  }
  return items;
}

@Injectable()
export class TonProvider {
  constructor(private readonly config: ConfigService) {}

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    const key = this.config.get<string>('TONCENTER_API_KEY');
    const url = 'https://toncenter.com/api/v3/' + path + '?' + new URLSearchParams(params);
    const request = () => fetch(url, {
      headers: key ? { 'X-API-Key': key } : {},
      signal: AbortSignal.timeout(15000),
    });
    let response = await request();
    for (let attempt = 0; response.status === 429 && attempt < 3; attempt++) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 1250 * 2 ** attempt));
      response = await request();
    }
    if (!response.ok) throw new Error('TON Center HTTP ' + response.status);
    return response.json() as Promise<T>;
  }

  async fetchBalance(address: string) {
    const { accounts } = await this.get<{ accounts: { balance: string }[] }>('accountStates', { address });
    const balance = accounts[0]?.balance;
    return { asset: 'GRAM', amount: balance == null ? null : Number(balance) / 1e9,
      diag: balance == null ? 'TON Center: account not found' : null };
  }

  async fetchTx(hash: string): Promise<TransferItem | null> {
    const { transactions } = await this.get<{ transactions: Transaction[] }>('transactions', { hash, limit: '1' });
    if (!transactions.length) return null;
    const items = transfers(transactions[0]);
    const data = await this.get<Metadata & { actions: Action[] }>('actions', {
      tx_hash: hash, action_type: 'jetton_transfer', limit: '1000',
    });
    for (const action of data.actions) {
      if (!action.success || action.type !== 'jetton_transfer') continue;
      const d = action.details;
      if (!d.asset || !d.sender || !d.receiver) continue;
      const token = jetton(data, d.asset, d.amount);
      if (token) items.push({ ...token, network: 'TON', source: 'toncenter',
        hash: Buffer.from(transactions[0].hash, 'base64').toString('hex'),
        from: d.sender.toLowerCase(), to: d.receiver.toLowerCase(), timestamp: transactions[0].now * 1000 });
    }
    if (!items.length) return null;
    return items.length === 1 ? items[0] : { ...items[0], transfers: items };
  }

  async fetchTokenBalances(owner: string) {
    const holdings = [];
    for (let offset = 0; ; offset += 500) {
      const data = await this.get<Metadata & { jetton_wallets: { jetton: string; balance: string }[] }>(
        'jetton/wallets', { owner_address: owner, exclude_zero_balance: 'true', limit: '500', offset: String(offset) });
      for (const wallet of data.jetton_wallets) {
        const token = jetton(data, wallet.jetton, wallet.balance);
        if (token) holdings.push(token);
      }
      if (data.jetton_wallets.length < 500) return holdings;
    }
  }

  async fetchWalletTransfers(account: string, opts: { native: boolean; token?: boolean; limit: number }) {
    const items: TransferItem[] = [];
    if (opts.native) {
      for (let offset = 0; offset < opts.limit;) {
        const size = Math.min(500, opts.limit - offset);
        const { transactions } = await this.get<{ transactions: Transaction[] }>('transactions', {
          account, limit: String(size), offset: String(offset), sort: 'desc',
          include_msg_body: 'false',
        });
        items.push(...transactions.flatMap(transfers));
        if (transactions.length < size || items.length >= opts.limit) break;
        offset += size;
      }
    }
    if (opts.token) {
      for (let offset = 0; offset < opts.limit;) {
        const size = Math.min(500, opts.limit - offset);
        const data = await this.get<Metadata & { jetton_transfers: JettonTransfer[] }>('jetton/transfers', {
          owner_address: account, limit: String(size), offset: String(offset), sort: 'desc',
        });
        for (const t of data.jetton_transfers) {
          if (t.transaction_aborted || !t.source || !t.destination || !t.jetton_master) continue;
          const token = jetton(data, t.jetton_master, t.amount);
          if (token) items.push({ ...token, network: 'TON', source: 'toncenter',
            hash: Buffer.from(t.transaction_hash, 'base64').toString('hex'),
            from: t.source.toLowerCase(), to: t.destination.toLowerCase(), timestamp: t.transaction_now * 1000 });
        }
        if (data.jetton_transfers.length < size) break;
        offset += size;
      }
    }
    items.sort((a, b) => b.timestamp! - a.timestamp!);
    return { transfers: items.slice(0, opts.limit), diag: null, source: 'toncenter' };
  }
}
