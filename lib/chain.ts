/** Read-only blockchain access (balances). Never signs anything. */
import { createPublicClient, erc20Abi, http, type Address } from "viem";
import { baseSepolia } from "viem/chains";
import { ALLOWED_CHAIN_ID, USDC_ADDRESS } from "./config";

if (baseSepolia.id !== ALLOWED_CHAIN_ID) {
  throw new Error("Internal error: chain definition is not Base Sepolia.");
}

export function publicClient() {
  return createPublicClient({
    chain: baseSepolia,
    transport: http(process.env.BASE_SEPOLIA_RPC_URL || undefined),
  });
}

/** Test-USDC balance in base units. */
export async function getUsdcBalance(address: Address): Promise<bigint> {
  return publicClient().readContract({
    address: USDC_ADDRESS,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [address],
  });
}

/** Test-ETH balance in wei. */
export async function getEthBalance(address: Address): Promise<bigint> {
  return publicClient().getBalance({ address });
}
