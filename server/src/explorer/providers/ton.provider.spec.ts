import { ConfigService } from '@nestjs/config';
import { TonProvider, TON_USDT } from './ton.provider';

describe('TonProvider', () => {
  const provider = new TonProvider(new ConfigService());
  const hash = 'ab'.repeat(32);
  const message = { source: '0:AB', destination: '0:CD', value: '1234567890' };
  const tx = {
    hash: Buffer.from(hash, 'hex').toString('base64'), now: 123,
    in_msg: { source: null, destination: '0:AB', value: null },
    out_msgs: [message, { ...message, value: '1' }],
  };
  afterEach(() => { jest.restoreAllMocks(); });

  it('converts nanograms and keeps multiple internal messages', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ transactions: [tx] }))
      .mockResolvedValueOnce(Response.json({ actions: [] }));
    const result = await provider.fetchTx(hash);
    expect(result?.transfers).toHaveLength(2);
    expect(result?.transfers?.[0]).toMatchObject({
      network: 'TON', asset: 'GRAM', amount: 1.23456789, timestamp: 123000,
      from: '0:ab', to: '0:cd', hash,
    });
    expect(result?.transfers?.[1].amount).toBe(1e-9);
  });

  it('uses the official USDT master and Jetton decimals, skipping aborted transfers', async () => {
    const transfer = { ...message, transaction_hash: tx.hash, transaction_now: 456,
      jetton_master: TON_USDT.toUpperCase(), amount: '1234567' };
    const metadata = { '0:AB': { token_info: [{ type: 'jetton_masters', symbol: 'TEST', extra: { decimals: '2' } }] } };
    jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ jetton_transfers: [transfer, { ...transfer, transaction_aborted: true }] }))
      .mockResolvedValueOnce(Response.json({ metadata, jetton_wallets: [{ jetton: '0:AB', balance: '123' }] }))
      .mockResolvedValueOnce(Response.json({ transactions: [tx] }))
      .mockResolvedValueOnce(Response.json({ actions: [{ type: 'jetton_transfer', success: true,
        details: { sender: message.source, receiver: message.destination, amount: transfer.amount, asset: TON_USDT } }] }));
    const history = await provider.fetchWalletTransfers('0:ab', { native: false, token: true, limit: 5 });
    expect(history.transfers).toHaveLength(1);
    expect(history.transfers[0]).toMatchObject({ contract: TON_USDT, asset: 'USDT', amount: 1.234567, hash });
    expect(await provider.fetchTokenBalances('0:ab')).toMatchObject([{ asset: 'TEST', amount: 1.23 }]);
    expect((await provider.fetchTx(hash))?.transfers?.[2]).toMatchObject({ asset: 'USDT', amount: 1.234567 });
  });

  it('reads incoming transfers and account balances', async () => {
    jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ accounts: [{ balance: '2000000000' }] }))
      .mockResolvedValueOnce(Response.json({ transactions: [{ ...tx, in_msg: message, out_msgs: [] }] }));
    expect(await provider.fetchBalance('0:cd')).toMatchObject({ asset: 'GRAM', amount: 2 });
    const result = await provider.fetchWalletTransfers('0:cd', { native: true, limit: 10 });
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0].to).toBe('0:cd');
  });
});
