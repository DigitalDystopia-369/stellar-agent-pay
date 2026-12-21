// Bootstrap a funded Stellar testnet account and prove a payment works end to end.
// Usage: node scripts/bootstrap.js
import { Keypair, Horizon, Networks, TransactionBuilder, Operation, Asset, BASE_FEE } from '@stellar/stellar-sdk';
import fs from 'node:fs';

const HORIZON = 'https://horizon-testnet.stellar.org';
const server = new Horizon.Server(HORIZON);

async function fund(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
  return res.json();
}

async function main() {
  const path = '.keys.json';
  let keys;
  if (fs.existsSync(path)) {
    keys = JSON.parse(fs.readFileSync(path, 'utf8'));
    console.log('reusing existing .keys.json');
  } else {
    const agent = Keypair.random();
    const merchant = Keypair.random();
    keys = {
      agentPublic: agent.publicKey(),
      agentSecret: agent.secret(),
      merchantPublic: merchant.publicKey(),
      merchantSecret: merchant.secret(),
      network: 'testnet',
    };
    fs.writeFileSync(path, JSON.stringify(keys, null, 2));
    console.log('generated new keypairs');
  }

  console.log('agent   :', keys.agentPublic);
  console.log('merchant:', keys.merchantPublic);

  for (const [label, pub] of [['agent', keys.agentPublic], ['merchant', keys.merchantPublic]]) {
    try {
      await server.loadAccount(pub);
      console.log(`${label}: already funded`);
    } catch {
      console.log(`${label}: funding via friendbot...`);
      await fund(pub);
      console.log(`${label}: funded`);
    }
  }

  const account = await server.loadAccount(keys.agentPublic);
  const xlm = account.balances.find((b) => b.asset_type === 'native');
  console.log('agent XLM balance:', xlm.balance);

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: keys.merchantPublic, asset: Asset.native(), amount: '1' }))
    .setTimeout(30)
    .build();
  tx.sign(Keypair.fromSecret(keys.agentSecret));
  const result = await server.submitTransaction(tx);
  console.log('PAYMENT OK');
  console.log('tx hash:', result.hash);
  console.log('explorer: https://stellar.expert/explorer/testnet/tx/' + result.hash);

  const after = await server.loadAccount(keys.merchantPublic);
  console.log('merchant XLM balance:', after.balances.find((b) => b.asset_type === 'native').balance);
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
