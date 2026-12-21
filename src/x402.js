// x402-style client: fetch a URL, and if the server answers 402 Payment Required,
// pay the quoted amount through the policy-checked wallet and retry once with the receipt.
//
// The payment requirement is parsed from the 402 response body. We only support the
// fields we understand and we refuse anything else rather than guessing.

const SUPPORTED_NETWORKS = ['stellar:testnet', 'stellar:pubnet'];

export function parseRequirement(res, body) {
  const req = body?.payment ?? body;
  if (!req || typeof req !== 'object') return { ok: false, error: 'no payment requirement in 402 body' };
  const { destination, amount, asset = 'XLM', network = 'stellar:testnet', memo } = req;
  if (!destination || !amount) return { ok: false, error: 'payment requirement missing destination or amount' };
  if (!SUPPORTED_NETWORKS.includes(network)) return { ok: false, error: `unsupported network ${network}` };
  return { ok: true, requirement: { destination, amount: String(amount), asset, network, memo } };
}

/**
 * Fetch with automatic x402 payment.
 * @param {string} url
 * @param {object} opts
 * @param {import('./wallet.js').AgentWallet} opts.wallet
 * @param {object} [opts.init] fetch init
 * @returns {Promise<{paid:boolean, status:number, body:string, payment?:object}>}
 */
export async function fetchWithPayment(url, { wallet, init = {} } = {}) {
  const first = await fetch(url, init);
  if (first.status !== 402) {
    return { paid: false, status: first.status, body: await first.text() };
  }

  let parsed;
  try {
    parsed = parseRequirement(first, await first.json());
  } catch {
    return { paid: false, status: 402, body: '402 response body was not JSON', error: 'unparseable_402' };
  }
  if (!parsed.ok) {
    return { paid: false, status: 402, body: '', error: parsed.error };
  }

  const { requirement } = parsed;
  if (requirement.network === 'stellar:pubnet' && wallet.network !== 'mainnet') {
    return { paid: false, status: 402, body: '', error: 'server wants mainnet but this wallet is on testnet' };
  }

  const payment = await wallet.pay({
    destination: requirement.destination,
    amount: requirement.amount,
    asset: requirement.asset,
    memo: requirement.memo,
  });
  if (!payment.ok) {
    return { paid: false, status: 402, body: '', error: `policy refused: ${payment.reason} (${payment.detail})`, payment };
  }

  const retry = await fetch(url, {
    ...init,
    headers: { ...(init.headers || {}), 'X-Payment-Tx': payment.txHash },
  });
  return { paid: true, status: retry.status, body: await retry.text(), payment };
}
