// A dry run deploys nothing, so what it hands back is pretend. Its address says
// so, which lets the loop avoid loading it or claiming that anything changed.
const PRETEND_HOST = ".dry-run.invalid";

export function pretendUrl(what: "preview" | "ship" | "rollback"): string {
  return `https://nothing-${what === "preview" ? "deployed" : what === "ship" ? "shipped" : "rolled-back"}${PRETEND_HOST}`;
}

export function isPretend(url: string | undefined): boolean {
  return url !== undefined && url.endsWith(PRETEND_HOST);
}
