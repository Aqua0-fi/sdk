// Single-function ABIs copied from the Aqua0 contracts (AssetVaultFunctionsAbi, CrosschainAssetVaultAbi,
// VaultRegistryFunctionsAbi, VaultFactoryFunctionsAbi, ERC20Abi). A guard decodes against exactly one function, so any other call fails to decode.

export const ERC20_APPROVE_ABI = [
  {
    type: "function",
    name: "approve",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "nonpayable",
  },
] as const;

export const VAULT_FACTORY_CREATE_VAULT_ABI = [
  {
    type: "function",
    name: "createVault",
    inputs: [
      { name: "token", type: "address" },
      { name: "assetId", type: "string" },
    ],
    outputs: [{ name: "vault", type: "address" }],
    stateMutability: "nonpayable",
  },
] as const;

export const ASSET_VAULT_DEPOSIT_ABI = [
  {
    type: "function",
    name: "deposit",
    inputs: [
      { name: "assets", type: "uint256" },
      { name: "receiver", type: "address" },
    ],
    outputs: [{ name: "received", type: "uint256" }],
    stateMutability: "nonpayable",
  },
] as const;

export const ASSET_VAULT_WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    inputs: [
      { name: "assets", type: "uint256" },
      { name: "receiver", type: "address" },
      { name: "owner", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "nonpayable",
  },
] as const;

export const ASSET_VAULT_SET_COMMITMENTS_ABI = [
  {
    type: "function",
    name: "setCommitments",
    inputs: [
      { name: "lp", type: "address" },
      {
        name: "updates",
        type: "tuple[]",
        components: [
          { name: "strategyId", type: "uint256" },
          { name: "position", type: "uint8" },
          { name: "amount", type: "uint256" },
          { name: "tickLower", type: "int24" },
          { name: "tickUpper", type: "int24" },
        ],
      },
      { name: "solanaOwner", type: "bytes32" },
      { name: "auth", type: "bytes" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

export const ASSET_VAULT_ASSET_ABI = [
  {
    type: "function",
    name: "asset",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
    stateMutability: "view",
  },
] as const;

export const VAULT_REGISTRY_VAULT_FOR_ASSET_ABI = [
  {
    type: "function",
    name: "vaultForAsset",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{ name: "", type: "address" }],
    stateMutability: "view",
  },
] as const;
