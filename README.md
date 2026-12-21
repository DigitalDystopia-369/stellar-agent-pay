# stellar-agent-pay

An MCP server that gives an AI agent a Stellar wallet it **cannot** spend outside a policy.

Agents got wallets in 2026 — x402 and MPP payments are live on Stellar mainnet, and the Stellar
CLI ships commands built for agents. What did not arrive with them is a spending limit. An agent
that holds a key can move money, and a prompt injection, a hallucinated destination or a
compromised tool can move all of it. This project puts a policy between the agent and the chain.

The policy is checked **before a transaction is built**. A refused payment never reaches Horizon,
so a refusal costs nothing and cannot leave a partial state.

## What it does

- Holds a Stellar keypair and submits real payments on testnet or mainnet.
- Enforces a policy on every payment: per-payment cap, daily cap, destination allowlist, asset
  allowlist, optional expiry.
- Returns a stable reason code on every decision, so an operator can grep the log and know
  exactly why a payment was refused.
- Handles `402 Payment Required`: fetches a URL, pays the quoted amount through the policy, and
  retries once with the transaction hash as the receipt.
- Exposes all of it as MCP tools, so any MCP-capable agent can use it without custom glue.

## Tools

| Tool | What it does |
|---|---|
| `wallet_status` | Public key, network, active policy, spent today, remaining today |
| `wallet_balance` | On-chain balances |
| `wallet_pay` | Pay XLM. Refused by the policy before any transaction is built |
| `wallet_history` | Today's payments from the local ledger |
| `fetch_paid` | Fetch a URL, paying an x402 requirement if the server asks |

## How to run

```bash
npm install
node scripts/bootstrap.js     # creates .keys.json and funds two testnet accounts via friendbot
node --test test/             # 17 tests, no network required
node scripts/demo.js          # end-to-end demo on testnet, prints real tx hashes
```

To run the MCP server:

```bash
AGENT_STELLAR_SECRET=S... \
AGENT_STELLAR_NETWORK=testnet \
AGENT_POLICY_FILE=policy.json \
node src/mcp-server.js
```

MCP client config:

```json
{
  "mcpServers": {
    "stellar-agent-pay": {
      "command": "node",
      "args": ["src/mcp-server.js"],
      "env": {
        "AGENT_STELLAR_SECRET": "S...",
        "AGENT_STELLAR_NETWORK": "testnet"
      }
    }
  }
}
```

## Policy

```json
{
  "version": 1,
  "maxPerPayment": "5",
  "maxDaily": "20",
  "allowedDestinations": ["GDGMOIKWKL65A6CK4MW3IYFWUCYQX4SDIVSAVWMHVFC5BDL3EDJKRLNU"],
  "allowedAssets": ["XLM"],
  "expiresAt": null
}
```

An empty `allowedDestinations` means any destination. Anything else is a deny-by-default
allowlist.

## Reason codes

Every decision returns one of these. They are stable and documented; renaming one is a breaking
change.

| Code | Meaning |
|---|---|
| `ok` | Within policy, transaction submitted |
| `amount_invalid` | Not a decimal amount |
| `amount_non_positive` | Amount must be greater than zero |
| `over_per_payment_cap` | Above `maxPerPayment` |
| `over_daily_cap` | Would exceed `maxDaily` for the current UTC day |
| `destination_invalid` | Not a Stellar public key |
| `destination_not_allowlisted` | Not in `allowedDestinations` |
| `asset_not_allowlisted` | Not in `allowedAssets` |
| `policy_expired` | `expiresAt` has passed |
| `ledger_corrupt` | Policy or ledger file is not usable |

## Verified on testnet

Real transactions from `node scripts/demo.js`:

| What | Transaction |
|---|---|
| Permitted 1 XLM payment | `b40e5305209e3447016817d0b8ca14b76b75d4daaac2ccecd5c553e07e5528c9` |
| x402 paid fetch, 0.5 XLM | `ddf158a61d357767775522320ab5b9def7efd56588862f73226931372b6ff60b` |

Two refusals in the same run — over the per-payment cap, and a destination outside the
allowlist — produced **no transaction at all**.

Agent account: `GC2EAFMGCQ2C3UT6PQSEXFY3XKT7KSFJV532VZOGDFIS6UEDB4VNWGUA`
Merchant account: `GDGMOIKWKL65A6CK4MW3IYFWUCYQX4SDIVSAVWMHVFC5BDL3EDJKRLNU`

All 21 tests pass.

## What is real and what is not

Real: the wallet, the policy engine, the ledger, the x402 client, the MCP server, and the
testnet transactions above. All 17 tests pass and the demo runs clean.

Not built yet, and deliberately not faked:
- No Soroban contract. The policy runs in the agent process, so a compromised host can bypass
  it. Moving the policy on-chain is the obvious next step.
- The x402 client implements the flow, not a specific published spec revision. It parses
  `payment.{destination,amount,asset,network,memo}` and refuses anything else rather than
  guessing.
- Mainnet is supported in code but has never been run. Only testnet has been exercised.

The daily-cap race is closed: the budget is **reserved before the transaction is submitted**
and released if submission fails, so two concurrent payments cannot both spend the same budget.
The ledger is written atomically (temp file plus rename) so a torn write cannot corrupt the cap.
Four tests cover the reservation lifecycle.

## Why this, and not a payments app

The hackathon is wide open, so the question is what is actually missing. Payments apps are
solved. Agent wallets are new and mostly unbounded. The gap is not "can an agent pay" but "what
stops an agent from paying for the wrong thing". That is a small, honest, verifiable piece of
work rather than a large speculative one.

## License

MIT
