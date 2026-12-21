#!/usr/bin/env node
// MCP server: gives an AI agent a Stellar wallet that cannot spend outside a policy.
//
// Tools exposed:
//   wallet_status   - public key, network, policy, spend today, remaining today
//   wallet_balance  - on-chain balances
//   wallet_pay      - pay XLM, refused by the policy before any transaction is built
//   wallet_history  - today's payments from the local ledger
//   fetch_paid      - fetch a URL, paying an x402 requirement if the server asks
//
// Config via env:
//   AGENT_STELLAR_SECRET  required, S... key
//   AGENT_STELLAR_NETWORK testnet (default) or mainnet
//   AGENT_POLICY_FILE     optional JSON policy file
//   AGENT_LEDGER_FILE     optional ledger path (default .ledger.json)

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import { AgentWallet } from './wallet.js';
import { defaultPolicy, REASON } from './policy.js';
import { fetchWithPayment } from './x402.js';

const secret = process.env.AGENT_STELLAR_SECRET;
if (!secret) {
  console.error('AGENT_STELLAR_SECRET is required');
  process.exit(1);
}

const network = process.env.AGENT_STELLAR_NETWORK || 'testnet';
const policyPath = process.env.AGENT_POLICY_FILE;
const ledgerPath = process.env.AGENT_LEDGER_FILE || '.ledger.json';

function loadPolicy() {
  if (!policyPath) return defaultPolicy();
  return { ...defaultPolicy(), ...JSON.parse(fs.readFileSync(policyPath, 'utf8')) };
}

const wallet = new AgentWallet({ secret, network, policy: loadPolicy(), ledgerPath });

const server = new McpServer({ name: 'stellar-agent-pay', version: '1.0.0' });

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

server.tool('wallet_status', 'Public key, network, active policy and how much of the daily cap is left', {}, async () => {
  return text(await wallet.status());
});

server.tool('wallet_balance', 'On-chain balances for the agent wallet', {}, async () => {
  return text({ publicKey: wallet.publicKey, balances: await wallet.balance() });
});

server.tool(
  'wallet_pay',
  'Pay XLM from the agent wallet. Refused by the policy before any transaction is built.',
  {
    destination: z.string().describe('Stellar public key, G...'),
    amount: z.string().describe('Decimal amount, e.g. "0.5"'),
    memo: z.string().optional().describe('Optional text memo, max 28 bytes'),
  },
  async ({ destination, amount, memo }) => {
    const result = await wallet.pay({ destination, amount, asset: 'XLM', memo });
    return text(result);
  }
);

server.tool('wallet_history', "Today's payments recorded in the local ledger", {}, async () => {
  const ledger = wallet.loadLedger();
  return text(ledger);
});

server.tool(
  'fetch_paid',
  'Fetch a URL. If the server answers 402 Payment Required, pay the quoted amount through the policy and retry once.',
  { url: z.string().describe('Absolute URL') },
  async ({ url }) => {
    const result = await fetchWithPayment(url, { wallet });
    return text(result);
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`stellar-agent-pay ready on ${network} as ${wallet.publicKey()}`);
console.error(`reason codes: ${Object.values(REASON).join(', ')}`);
