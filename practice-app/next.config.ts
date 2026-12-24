import type { NextConfig } from "next";

const config: NextConfig = {
  // The repo above has its own lockfile, so say which folder is the app.
  turbopack: { root: import.meta.dirname },
};

export default config;
