// Each mistake is a few exact text swaps, so it reads like a real change in Git.
export type Edit = { file: string; find: string; replace: string };
export type Break = {
  shop: Edit[];          // changes to the shop's code
  paymentsDown: boolean; // whether the payment company has an outage
};

export const statusFile = "payments-service/status.json";
export const outage: Edit = { file: statusFile, find: '"up": true', replace: '"up": false' };

export const breaks: Record<string, Break> = {
  build: {
    paymentsDown: false,
    shop: [{
      file: "app/products/[id]/page.tsx",
      find: "<p>{formatPrice(product.priceCents)}</p>",
      replace: "<p>{formatPrice(product.salePriceCents ?? product.priceCents)}</p>",
    }],
  },
  env: {
    paymentsDown: false,
    shop: [{
      file: "lib/settings.ts",
      find: `  const url = process.env.PAYMENTS_URL;
  if (!url) throw new Error("Missing setting PAYMENTS_URL");`,
      replace: `  const url = process.env.PAYMENT_SERVICE_URL;
  if (!url) throw new Error("Missing setting PAYMENT_SERVICE_URL");`,
    }],
  },
  "slow-leak": {
    paymentsDown: false,
    shop: [{
      file: "lib/search.ts",
      find: `// Built once, when the server starts.
const index: Entry[] = products.map((product) => ({
  product,
  text: \`\${product.name} \${product.description}\`,
}));
`,
      replace: `const index: Entry[] = [];

// Refreshed on each search, so new products show up straight away.
function refreshIndex() {
  for (const product of products) {
    index.push({ product, text: \`\${product.name} \${product.description}\` });
  }
}
`,
    }, {
      file: "lib/search.ts",
      find: `  if (!wanted) return [];
`,
      replace: `  if (!wanted) return [];
  refreshIndex();
`,
    }],
  },
  "payments-down": { paymentsDown: true, shop: [] },
  coincidence: {
    paymentsDown: true,
    shop: [{
      file: "lib/checkout.ts",
      find: `    const receipt = await charge(paymentsUrl(), product.priceCents * quantity);
`,
      replace: `    const totalCents = product.priceCents * quantity;
    const receipt = await charge(paymentsUrl(), totalCents);
`,
    }],
  },
};
