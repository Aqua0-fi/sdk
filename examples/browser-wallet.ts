// A web page that deposits with the visitor's own wallet. No key is in the code, and the wallet asks before it sends.
//
// Run: bun examples/browser-wallet.html, then open the address it prints in a browser with a wallet.
// "Check deposit" prepares and checks, and sends nothing. "Send deposit" asks the wallet to sign.
import { createWalletClient, custom, parseUnits, type EIP1193Provider } from "viem";
import { base } from "viem/chains";
import { Aqua0Error, createAqua0Client, type Aqua0Client, type Prepared } from "../src/index.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const [connect, check, send] = [element<HTMLButtonElement>("connect"), element<HTMLButtonElement>("check"), element<HTMLButtonElement>("send")];
const say = (line: string) => void (element("log").textContent += `${line}\n`);

let aqua0: Aqua0Client | undefined;
let prepared: Prepared | undefined;

/** Runs a click handler and shows what went wrong in the page. */
const onClick = (button: HTMLButtonElement, run: () => Promise<void>) =>
  button.addEventListener("click", () => {
    run().catch((error: unknown) => say(error instanceof Aqua0Error ? `${error.name}: ${error.message}` : `Stopped: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`));
  });

onClick(connect, async () => {
  // With Privy, use the wallet's `await wallet.getEthereumProvider()` here in place of `window.ethereum`.
  const provider = (window as { ethereum?: EIP1193Provider }).ethereum;
  if (!provider) return say("No wallet found in this browser.");
  const [account] = await provider.request({ method: "eth_requestAccounts" });
  const wallet = createWalletClient({ account: account!, chain: base, transport: custom(provider) });
  // The SDK refuses a wallet on another chain, so switch it first.
  await wallet.switchChain({ id: base.id });
  aqua0 = createAqua0Client({ wallet });
  check.disabled = false;
  say(`Connected ${account}`);
});

onClick(check, async () => {
  send.disabled = true;
  prepared = await aqua0!.prepareDeposit({ chainId: base.id, asset: USDC, amount: parseUnits(element<HTMLInputElement>("amount").value, 6) });
  for (const line of (await aqua0!.verify(prepared)).checks) say(`ok: ${line}`);
  send.disabled = false;
});

onClick(send, async () => {
  send.disabled = true; // One click sends once.
  const result = await aqua0!.execute(prepared!);
  say(`Deposited in ${result.steps.at(-1)?.id}`);
});
