import rhamarCatalog from "./rhamar-catalog.json" with { type: "json" };
/**
 * Integrated vendors shown in the ABI marketplace (public homepage, /directory,
 * /providers/[slug] and the logged-in Marketplace all read this one list).
 *
 * Provider sources and checked dates describe the display snapshot. Published
 * vendor prices are not ABI retail prices. RH Amar prices and stock are omitted;
 * its public catalogue is browse-only. No dataset entry enables a purchase.
 */
export const VERIFIED_ON = "2026-11-11";

export type ProviderKind = "service" | "physical";

export type ProviderAction = {
  id: string;
  name: string;
  /** Standalone title for a listing card, where the provider is named beside it. */
  listingTitle: string;
  description: string;
  /** What an agent calls or orders: an API endpoint or a SKU prefix. */
  reference: string;
  /** The headline price, e.g. "From €3.00" or "10 credits". */
  price: string;
  /** What the price means, e.g. "Before tax and shipping". */
  priceDetail: string;
  /** Short price for the action list, e.g. "1 credit/call" or "From €3.00/print". */
  unitPrice: string;
  /** Optional muted line under unitPrice, e.g. an estimated dollar cost. */
  unitNote?: string;
  facts: string[];
  examples?: string[];
  image?: string;
  categories?: string[];
  sourceUrl?: string;
  brand?: string;
};

export type ProviderSource = { label: string; url: string };

export type IntegratedProvider = {
  slug: string;
  name: string;
  monogram: string;
  /** Vendor's own mark, copied from its website into /public/vendors. */
  logo: { src: string; width: number; height: number };
  website: string;
  kind: ProviderKind;
  kindLabel: string;
  categories: string[];
  tagline: string;
  description: string;
  actionNoun: string;
  pricingSummary: string;
  pricingNote: string;
  status: {
    label: string;
    detail: string;
  };
  actions: ProviderAction[];
  sources: ProviderSource[];
  verifiedOn?: string;
};

/** ScrapingAnt plans, from scrapingant.com (monthly price in USD, credits/month). */
export const SCRAPINGANT_PLANS = [
  { name: "Enthusiast", usdPerMonth: 19, credits: 100_000 },
  { name: "Startup", usdPerMonth: 49, credits: 500_000 },
  { name: "Business", usdPerMonth: 249, credits: 3_000_000 },
  { name: "Business Pro", usdPerMonth: 599, credits: 8_000_000 },
] as const;

/** Estimated vendor cost of `credits` on a plan, in USD. Not an ABI price. */
export function creditCostUsd(credits: number, plan: (typeof SCRAPINGANT_PLANS)[number]) {
  return (credits * plan.usdPerMonth) / plan.credits;
}

export function formatUsd(value: number) {
  if (value >= 1) return `$${value.toFixed(2)}`;
  // Two significant figures keeps fractions of a cent readable.
  return `$${Number(value.toPrecision(2)).toString()}`;
}

/** "≈ $0.0019" on ScrapingAnt's entry plan. An estimate of the vendor's cost, not an ABI price. */
function estimateNote(credits: number) {
  return `≈ ${formatUsd(creditCostUsd(credits, SCRAPINGANT_PLANS[0]))}`;
}

function creditEstimate(credits: number) {
  const low = SCRAPINGANT_PLANS[0];
  const high = SCRAPINGANT_PLANS[SCRAPINGANT_PLANS.length - 1];
  return `Estimated vendor cost ${formatUsd(creditCostUsd(credits, low))} per request on ${low.name} ($${low.usdPerMonth} for ${low.credits.toLocaleString("en-US")} credits), ${formatUsd(creditCostUsd(credits, high))} on ${high.name}. Not an ABI price.`;
}

export const INTEGRATED_PROVIDERS: IntegratedProvider[] = [
  {
    slug: "prodigi",
    name: "Prodigi",
    monogram: "P",
    logo: { src: "/vendors/prodigi.svg", width: 1000, height: 1415 },
    website: "https://www.prodigi.com",
    kind: "physical",
    kindLabel: "Physical goods",
    categories: ["Print on demand", "Wall art"],
    tagline: "Print-on-demand art prints, posters and canvas, made and shipped worldwide.",
    description:
      "Agents can find a print product, get an exact quote for a delivery address, and hand over artwork. Prodigi prints it in the lab nearest the customer and ships it.",
    actionNoun: "products",
    pricingSummary: "From €3.00/print",
    pricingNote:
      "Prodigi's wholesale “from” prices, before tax and shipping, in the currency Prodigi lists. The exact price depends on size, options and the delivery address, so every order is quoted first.",
    status: {
      label: "Browse only",
      detail:
        "Ordering through ABI opens once a Prodigi account key is connected and ABI's prices for prints are set.",
    },
    actions: [
      {
        id: "enhanced-matte-art",
        name: "Enhanced matte art print",
        listingTitle: "Enhanced matte art print",
        description:
          "Prodigi's bestselling fine art paper, delivered rolled or flat, ready to frame.",
        reference: "SKU prefix GLOBAL-FAP · code EMA",
        price: "From €3.00",
        priceDetail: "Before tax and shipping. Other currencies are approximate.",
        unitPrice: "From €3.00/print",
        facts: [
          "200gsm paper, Giclée printing",
          'Sizes 4x6" to 100x50"',
          "Made in 24 to 72 hours",
          "Printed in the UK, EU, US, Canada or Australia",
        ],
        examples: [
          "GLOBAL-FAP-11X14",
          "GLOBAL-FAP-12X16",
          "GLOBAL-FAP-16X24",
          "GLOBAL-FAP-20X28",
          "GLOBAL-FAP-24X36",
        ],
      },
      {
        id: "budget-poster",
        name: "Budget poster",
        listingTitle: "Budget poster",
        description: "A bright white, affordable poster paper, delivered rolled or flat.",
        reference: "SKU prefix GLOBAL-BLP · code BLP",
        price: "From £3.00",
        priceDetail: "Before tax and shipping. Other currencies are approximate.",
        unitPrice: "From £3.00/poster",
        facts: [
          "170gsm paper, UVgel printing",
          'Sizes 4x6" to 40x60"',
          "Made in 72 hours",
          "Printed in the UK, EU, US, Canada, Australia or Sweden",
        ],
        examples: [
          "GLOBAL-BLP-5X7",
          "GLOBAL-BLP-11X14",
          "GLOBAL-BLP-18X24",
          "GLOBAL-BLP-21X28",
          "GLOBAL-BLP-24X24",
        ],
      },
      {
        id: "stretched-canvas",
        name: "Stretched canvas",
        listingTitle: "Stretched canvas",
        description: "400gsm artist-grade canvas, tensioned over a 38mm kiln-dried pine frame.",
        reference: "SKU prefix GLOBAL-CAN",
        price: "From £14.00",
        priceDetail: "Before tax and shipping. Other currencies are approximate.",
        unitPrice: "From £14.00/canvas",
        facts: [
          "Latex or UVgel inks",
          'Sizes 3x16" to 119x56"',
          "Made in 48 to 120 hours",
          "Printed in the UK, EU, US or Australia",
        ],
        examples: [
          "GLOBAL-CAN-12X16",
          "GLOBAL-CAN-16X20",
          "GLOBAL-CAN-24X32",
          "GLOBAL-CAN-28X40",
          "GLOBAL-CAN-30X40",
        ],
      },
      {
        id: "quote-order",
        name: "Quote an order",
        listingTitle: "Print order quote",
        description:
          "Exact items, shipping, tax and total for one delivery address, before anything is ordered.",
        reference: "POST /v5/quotes/order",
        price: "Quoted per order",
        priceDetail: "Prodigi returns the amounts and currency for that address.",
        unitPrice: "Per order",
        facts: ["Needs the catalogue variant, quantity, product options and a shipping address"],
      },
    ],
    sources: [
      {
        label: "Enhanced matte art paper",
        url: "https://www.prodigi.com/products/prints-and-posters/art-prints/enhanced-matte-art/",
      },
      {
        label: "Budget poster",
        url: "https://www.prodigi.com/products/prints-and-posters/posters/budget-poster/",
      },
      {
        label: "Stretched canvas",
        url: "https://www.prodigi.com/products/wall-art/canvas/stretched-canvas/stretched-canvas/",
      },
      {
        label: "Prodigi API v5 reference",
        url: "https://www.prodigi.com/print-api/docs/reference/",
      },
    ],
  },
  {
    slug: "scrapingant",
    name: "ScrapingAnt",
    monogram: "SA",
    logo: { src: "/vendors/scrapingant.png", width: 78, height: 160 },
    website: "https://scrapingant.com",
    kind: "service",
    kindLabel: "Tools & APIs",
    categories: ["Web scraping", "Lead research"],
    tagline:
      "Web scraping API with headless Chrome and rotating proxies, for agent research and lead lists.",
    description:
      "Agents fetch any public page as HTML or Markdown, or pull structured fields such as company name, contact details or price with AI extraction. Each call is billed in ScrapingAnt credits.",
    actionNoun: "actions",
    pricingSummary: "From 1 credit/call",
    pricingNote:
      "ScrapingAnt bills in credits per request, set by the browser and proxy used. The ≈ dollar figures are estimated vendor costs on the Enthusiast plan ($19 for 100,000 credits), not ABI prices. Failed requests are not charged credits.",
    status: {
      label: "Browse only",
      detail:
        "Paid calls through ABI open once a ScrapingAnt API key is connected and ABI's price per call is set.",
    },
    actions: [
      {
        id: "fetch-page",
        name: "Fetch a page",
        listingTitle: "Fetch a web page",
        description: "Raw HTML from a plain request, with no browser.",
        reference: "GET /v2/general · browser=false",
        price: "1 credit",
        priceDetail: creditEstimate(1),
        unitPrice: "1 credit/call",
        unitNote: estimateNote(1),
        facts: ["Datacenter proxy", "25 credits on a residential proxy"],
      },
      {
        id: "fetch-page-source",
        name: "Fetch page source in a browser",
        listingTitle: "Fetch page source in a browser",
        description: "Headless browser without JavaScript rendering.",
        reference: "GET /v2/general · return_page_source=true",
        price: "2 credits",
        priceDetail: creditEstimate(2),
        unitPrice: "2 credits/call",
        unitNote: estimateNote(2),
        facts: ["Datacenter proxy", "50 credits on a residential proxy"],
      },
      {
        id: "render-page",
        name: "Render a page with JavaScript",
        listingTitle: "Render a JavaScript page",
        description: "Headless Chrome with JavaScript, ScrapingAnt's default mode.",
        reference: "GET /v2/general",
        price: "10 credits",
        priceDetail: creditEstimate(10),
        unitPrice: "10 credits/call",
        unitNote: estimateNote(10),
        facts: ["Datacenter proxy", "125 credits on a residential proxy"],
      },
      {
        id: "page-markdown",
        name: "Page as Markdown",
        listingTitle: "Convert a page to Markdown",
        description: "The page converted to Markdown, ready for an LLM.",
        reference: "GET /v2/markdown",
        price: "By settings",
        unitPrice: "From 1 credit/call",
        unitNote: "Same settings as a page fetch",
        priceDetail:
          "Takes the same browser and proxy settings as a page fetch. ScrapingAnt reports the exact credits on each response.",
        facts: ["Returns JSON with the url and the markdown"],
      },
      {
        id: "ai-extract",
        name: "Extract fields with AI",
        listingTitle: "Extract fields with AI",
        description:
          "Structured data from a page from a plain list such as “company name, email, phone”.",
        reference: "GET /v2/extract · extract_properties",
        price: "Varies by page",
        unitPrice: "Varies by page",
        unitNote: "1 credit per 30 characters",
        priceDetail:
          "1 credit per 30 characters of page Markdown and output, plus the request's own cost.",
        facts: ["Good for pulling contact and company details for outreach"],
      },
      {
        id: "google-search",
        name: "Google results page",
        listingTitle: "Scrape Google results",
        description: "Any request to a Google domain.",
        reference: "GET /v2/general · google.com",
        price: "10 credits",
        priceDetail: creditEstimate(10),
        unitPrice: "10 credits/call",
        unitNote: estimateNote(10),
        facts: ["Datacenter proxy"],
      },
    ],
    sources: [
      { label: "ScrapingAnt plans", url: "https://scrapingant.com/" },
      { label: "API credit costs", url: "https://docs.scrapingant.com/credits-cost" },
      { label: "API basics", url: "https://docs.scrapingant.com/api-basics" },
      {
        label: "AI extractor",
        url: "https://docs.scrapingant.com/ai-data-extraction/ai-extractor",
      },
    ],
  },
  {
    slug: "rh-amar",
    name: "RH Amar",
    monogram: "RH",
    logo: { src: "/vendors/rh-amar.png", width: 640, height: 245 },
    website: "https://rhamaronline.com",
    kind: "physical",
    kindLabel: "Physical goods",
    categories: rhamarCatalog.categories.map((c) => c.name),
    tagline: "Food and drink from established grocery brands, organised by category.",
    description:
      "Explore RH Amar’s public trade catalogue, including baby food, pantry ingredients, drinks and snacks.",
    actionNoun: "products",
    pricingSummary: "Trade catalogue",
    pricingNote: "Display-only catalogue. Trade prices and live availability are not shown on ABI.",
    status: {
      label: "Browse only",
      detail: "Ordering through ABI is not enabled for this catalogue.",
    },
    verifiedOn: rhamarCatalog.observedOn,
    actions: rhamarCatalog.products.map((p) => ({
      id: `rh-amar-${p.id}`,
      name: p.name,
      listingTitle: p.name,
      description: `${p.brand} · ${p.sku}${p.pack ? ` · ${p.pack}` : ""}`,
      reference: p.sku,
      price: "Trade pricing",
      priceDetail: "Prices require a trade account with RH Amar.",
      unitPrice: "Trade pricing",
      facts: [p.brand, p.sku, p.pack].filter(Boolean),
      image: p.image,
      categories: p.categories,
      sourceUrl: p.url,
      brand: p.brand,
    })),
    sources: [
      { label: "RH Amar trade catalogue", url: "https://rhamaronline.com/products" },
      { label: "RH Amar", url: "https://rhamar.com/" },
    ],
  },
];

export function findProvider(slug: string) {
  return INTEGRATED_PROVIDERS.find((p) => p.slug === slug);
}

/** Filters providers by the catalog's search text and kind tab. */
export function matchProviders(query: string, kind: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return INTEGRATED_PROVIDERS.filter((p) => {
    if (kind && p.kind !== kind) return false;
    if (words.length === 0) return true;
    const haystack = [
      p.name,
      p.tagline,
      p.description,
      p.kindLabel,
      ...p.categories,
      ...p.actions.flatMap((a) => [a.name, a.description, a.reference]),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

/** One action or product of an integrated vendor, shown as its own listing. */
export type IntegratedListing = { provider: IntegratedProvider; action: ProviderAction };

/** Every vendor action and product as a listing, in provider order. */
export const INTEGRATED_LISTINGS: IntegratedListing[] = INTEGRATED_PROVIDERS.flatMap((provider) =>
  provider.actions.map((action) => ({ provider, action })),
);

/**
 * Listings for the catalog's search text and kind tab. A provider-level match
 * (its name, tagline or category) keeps all its listings; otherwise each
 * listing must match on its own words.
 */
export function matchListings(query: string, kind: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return INTEGRATED_LISTINGS.filter(({ provider, action }) => {
    if (kind && provider.kind !== kind) return false;
    if (words.length === 0) return true;
    const category = provider.categories.find(
      (c) => c.toLowerCase() === query.trim().toLowerCase(),
    );
    if (category && action.categories) return action.categories.includes(category);
    const haystack = [
      provider.name,
      provider.tagline,
      provider.kindLabel,
      ...(action.categories ?? provider.categories),
      ...(action.brand ? [action.brand] : []),
      action.name,
      action.listingTitle,
      action.description,
      action.reference,
    ]
      .join(" ")
      .toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}
