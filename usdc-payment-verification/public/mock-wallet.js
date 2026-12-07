// LOCAL MOCK WALLET for the browser-wallet exercise. It is NOT a wallet:
// it holds no keys, signs nothing and never looks for an installed wallet.
// It implements the small part of EIP-1193 that wallet-adapter.js uses and
// shows an in-page dialog so you can approve, decline or interrupt a request.
// "Approve" asks the local training server to record the request as if the
// wallet had broadcast it through its own network connection.

const REGISTERED = '0x1111111111111111111111111111111111111111';
const NOT_REGISTERED = '0x4444444444444444444444444444444444444444';
const short = value => `${value.slice(0, 6)}…${value.slice(-4)}`;
function providerError(code, message) { const error = new Error(message); error.code = code; return error; }

/** Decode transfer(address,uint256) the way a wallet would display it. */
export function describeTransfer(request) {
  const data = String(request.data ?? '');
  if (!/^0xa9059cbb[0-9a-fA-F]{128}$/.test(data)) return { label: 'Contract call', detail: data.slice(0, 18) };
  const recipient = `0x${data.slice(34, 74)}`;
  const units = BigInt(`0x${data.slice(74, 138)}`);
  const whole = units / 1_000_000n, fraction = (units % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return { label: `${whole}${fraction ? `.${fraction}` : ''} USDC`, recipient, contract: request.to };
}

export function createLocalMockWallet({ dialog, send }) {
  let selected = null;
  const choose = (title, body, buttons) => new Promise(resolve => {
    dialog.querySelector('[data-wallet-title]').textContent = title;
    const content = dialog.querySelector('[data-wallet-body]');
    content.replaceChildren(...body.map(([label, value]) => {
      const row = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = label; dd.textContent = value; row.append(dt, dd); return row;
    }));
    const actions = dialog.querySelector('[data-wallet-actions]');
    actions.replaceChildren(...buttons.map(([label, value, style]) => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = `button ${style}`; button.textContent = label;
      button.addEventListener('click', () => { dialog.close(); resolve(value); });
      return button;
    }));
    dialog.addEventListener('cancel', event => { event.preventDefault(); }, { once: true });
    dialog.showModal();
  });
  return {
    isLocalMockWallet: true,
    async request({ method, params }) {
      if (method === 'eth_requestAccounts') {
        const answer = await choose('Connect to Example API', [['Site', location.origin], ['Mock wallet', 'Local training only']], [
          [`Connect ${short(REGISTERED)} (registered)`, REGISTERED, 'primary'],
          [`Connect ${short(NOT_REGISTERED)} (another account)`, NOT_REGISTERED, 'secondary'],
          ['Decline', 'decline', 'secondary'],
        ]);
        if (answer === 'decline') throw providerError(4001, 'User rejected the request.');
        selected = answer;
        return [selected];
      }
      if (method === 'eth_chainId') return '0x1';
      if (method === 'wallet_switchEthereumChain') return null;
      if (method === 'eth_sendTransaction') {
        const request = params?.[0] ?? {};
        if (!selected || String(request.from).toLowerCase() !== selected) throw providerError(4100, 'Account not authorized.');
        const transfer = describeTransfer(request);
        const answer = await choose('Confirm payment', [
          ['Network', 'Ethereum mainnet (mock)'], ['Send', transfer.label], ['To', transfer.recipient ?? '—'],
          ['Token contract', transfer.contract ?? request.to], ['From', request.from], ['Network fee', 'Paid in ETH'],
        ], [
          ['Approve', 'approve', 'primary'], ['Reject', 'reject', 'secondary'],
          ['Approve, then lose the reply', 'lose', 'secondary'], ['Disconnect before sending', 'disconnect', 'secondary'],
        ]);
        if (answer === 'reject') throw providerError(4001, 'User rejected the request.');
        if (answer === 'disconnect') throw providerError(4900, 'Disconnected.');
        const { hash } = await send(request);
        if (answer === 'lose') throw new Error('The page lost the wallet reply.');
        return hash;
      }
      throw providerError(4200, `The local mock wallet does not support ${method}.`);
    },
  };
}
