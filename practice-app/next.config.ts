import type { NextConfig } from "next";

const config: NextConfig = {
  // Stops `next dev` adding its own AGENTS.md to the shop.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The repo above has its own lockfile, so say which folder is the app.
  turbopack: { root: import.meta.dirname },
};

export default config;
