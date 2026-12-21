// End-to-end demo on Stellar testnet.
// Shows: a permitted payment, two distinct policy refusals, and a full x402 paid fetch
// against a local server that answers 402 Payment Required.
//
// Usage: node scripts/demo.js
// Requires .keys.json from `node scripts/bootstrap.js`.
import http from 'node:http';
import fs from 'node:fs';
import { AgentWallet } from '../src/wallet.js';
import { defaultPolicy } from '../src/policy.js';
import { fetchWithPayment } from '../src/x402.js';

if (!fs.existsSync('.keys.json')) {
  console.error('run `node scripts/bootstrap.js` first');
  process.exit(1);
}
const keys = JSON.parse(fs.readFileSync('.keys.json', 'utf8'));

const policy = {
  ...defaultPolicy(),
  maxPerPayment: '5',
  maxDaily: '20',
  allowedDestinations: [keys.merchantPublic],
};
const wallet = new AgentWallet({
  secret: keys.agentSecret,
  network: 'testnet',
  policy,
  ledgerPath: '.demo-ledger.json',
});
fs.rmSync('.demo-ledger.json', { force: true });

const line = (s) => console.log('\n=== ' + s);

line('1. wallet status');
console.log(await wallet.status());

line('2. a permitted payment of 1 XLM');
const ok = await wallet.pay({ destination: keys.merchantPublic, amount: '1', memo: 'demo-ok' });
console.log(ok);

line('3. refused: 6 XLM is over the 5 XLM per-payment cap');
const overCap = await wallet.pay({ destination: keys.merchantPublic, amount: '6' });
console.log(overCap, '\n(no transaction was built)');

line('4. refused: destination is not on the allowlist');
const notAllowed = await wallet.pay({
  destination: 'GCKAGNNSTYE2KGAZMNQK7NIEBZBXYGGCYVYOA3IJOWOYLOEBQDGLUKNM',
  amount: '1',
});
console.log(notAllowed, '\n(no transaction was built)');

line('5. x402 paid fetch against a local 402 server');
const server = http.createServer((req, res) => {
  if (req.headers['x-payment-tx']) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: 'the paid resource', receipt: req.headers['x-payment-tx'] }));
    return;
  }
  res.writeHead(402, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      payment: {
        destination: keys.merchantPublic,
        amount: '0.5',
        asset: 'XLM',
        network: 'stellar:testnet',
        memo: 'x402-demo',
      },
    })
  );
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const paid = await fetchWithPayment(`http://127.0.0.1:${port}/resource`, { wallet });
console.log('paid:', paid.paid, 'status:', paid.status);
console.log('body:', paid.body);
console.log('payment:', paid.payment);
server.close();

line('6. wallet status after the run');
console.log(await wallet.status());
console.log('\ndemo complete. Every tx hash above is verifiable on Stellar testnet.');
