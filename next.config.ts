import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The dev-tools badge sits on the bottom tab bar on a phone; reviewers should see what users get.
  devIndicators: false,
  // /admin runs its SQL in PGlite (src/lib/admin/db.ts). Left to Node's require so its .wasm
  // and .data files load from node_modules (and are traced into the Vercel function).
  serverExternalPackages: ["@electric-sql/pglite"],
};

export default nextConfig;
