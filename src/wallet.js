// Stellar wallet wrapper. All network access lives here so the policy engine stays pure.
import { Keypair, Horizon, Networks, TransactionBuilder, Operation, Asset, BASE_FEE, Memo } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import { evaluate, recordSpend, settleSpend, rollLedger, fromStroops, REASON } from './policy.js';

const HORIZON = {
  testnet: 'https://horizon-testnet.stellar.org',
  mainnet: 'https://horizon.stellar.org',
};
const PASSPHRASE = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
};

export class AgentWallet {
  /**
   * @param {object} opts
   * @param {string} opts.secret  Stellar secret key (S...)
   * @param {'testnet'|'mainnet'} [opts.network]
   * @param {object} opts.policy
   * @param {string} [opts.ledgerPath] JSON file holding the spend ledger
   */
  constructor({ secret, network = 'testnet', policy, ledgerPath = '.ledger.json' }) {
    if (!secret || !secret.startsWith('S')) throw new Error('secret must be a Stellar S... key');
    if (!HORIZON[network]) throw new Error(`unknown network ${network}`);
    this.keypair = Keypair.fromSecret(secret);
    this.network = network;
    this.server = new Horizon.Server(HORIZON[network]);
    this.policy = policy;
    this.ledgerPath = ledgerPath;
  }

  get publicKey() {
    return this.keypair.publicKey();
  }

  loadLedger() {
    try {
      if (!fs.existsSync(this.ledgerPath)) return rollLedger(null);
      return rollLedger(JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8')));
    } catch {
      return { day: new Date().toISOString().slice(0, 10), spentTodayStroops: '0', entries: [], corrupt: true };
    }
  }

  saveLedger(ledger) {
    // Atomic write: a torn write would corrupt the daily cap and fail closed.
    const tmp = `${this.ledgerPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2));
    fs.renameSync(tmp, this.ledgerPath);
  }

  async balance() {
    const account = await this.server.loadAccount(this.publicKey);
    return account.balances.map((b) => ({
      asset: b.asset_type === 'native' ? 'XLM' : `${b.asset_code}:${b.asset_issuer}`,
      balance: b.balance,
    }));
  }

  async status() {
    const ledger = this.loadLedger();
    return {
      publicKey: this.publicKey,
      network: this.network,
      policy: this.policy,
      spentToday: fromStroops(ledger.spentTodayStroops ?? 0n),
      remainingToday: fromStroops(
        BigInt(this._toStroopsOrZero(this.policy.maxDaily)) - BigInt(ledger.spentTodayStroops ?? 0n)
      ),
      paymentsToday: ledger.entries.length,
    };
  }

  _toStroopsOrZero(v) {
    try {
      const s = String(v).trim();
      const [whole, frac = ''] = s.split('.');
      const padded = (frac + '0'.repeat(7)).slice(0, 7);
      return BigInt(whole) * 10000000n + BigInt(padded);
    } catch {
      return 0n;
    }
  }

  /**
   * Pay, subject to policy. Refuses before building a transaction if policy denies.
   * The daily cap is reserved before submission and released if submission fails, so two
   * concurrent payments cannot both spend the same budget.
   * @returns {Promise<{ok:boolean, reason:string, detail:string, txHash?:string, explorer?:string}>}
   */
  async pay({ destination, amount, asset = 'XLM', memo }) {
    let ledger = this.loadLedger();
    if (ledger.corrupt) {
      return { ok: false, reason: REASON.LEDGER_CORRUPT, detail: `ledger at ${this.ledgerPath} is not valid JSON` };
    }

    const decision = evaluate(this.policy, ledger, { destination, amount, asset });
    if (!decision.allowed) {
      return { ok: false, reason: decision.reason, detail: decision.detail };
    }

    // Reserve the budget before touching the network.
    ledger = recordSpend(ledger, { destination, amount, asset, memo }, null, new Date(), 'pending');
    const reservedIndex = ledger.entries.length - 1;
    this.saveLedger(ledger);

    try {
      const account = await this.server.loadAccount(this.publicKey);
      const builder = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: PASSPHRASE[this.network],
      }).addOperation(
        Operation.payment({
          destination,
          asset: asset === 'XLM' ? Asset.native() : Asset.fromString(asset),
          amount: String(amount),
        })
      );
      if (memo) builder.addMemo(Memo.text(String(memo).slice(0, 28)));
      const tx = builder.setTimeout(30).build();
      tx.sign(this.keypair);

      const result = await this.server.submitTransaction(tx);
      this.saveLedger(settleSpend(this.loadLedger(), reservedIndex, 'confirmed', result.hash));
      return {
        ok: true,
        reason: REASON.OK,
        detail: 'submitted',
        txHash: result.hash,
        explorer: `https://stellar.expert/explorer/${this.network}/tx/${result.hash}`,
      };
    } catch (err) {
      // Release the reservation so a failed submission does not eat the daily cap.
      try {
        this.saveLedger(settleSpend(this.loadLedger(), reservedIndex, 'failed', null));
      } catch { /* the original error is the one worth reporting */ }
      return { ok: false, reason: 'submit_failed', detail: String(err?.message ?? err) };
    }
  }
}
