"use client";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { INTEGRATED_LISTINGS, INTEGRATED_PROVIDERS } from "./vendor-directory-data";
import { ListingCarousel } from "./vendor-listings";
import "./vendor-directory.css";

const highlights = INTEGRATED_PROVIDERS.flatMap((provider) =>
  INTEGRATED_LISTINGS.filter((listing) => listing.provider.slug === provider.slug).slice(0, 4),
);
export function HomeCatalogue() {
  return (
    <section className="home-catalogue vendor-dir" aria-labelledby="home-catalogue-title">
      <header>
        <h2 id="home-catalogue-title">
          {INTEGRATED_LISTINGS.length.toLocaleString("en-US")} listings
        </h2>
        <Link href="/directory">
          Explore the catalogue <ArrowUpRight size={17} aria-hidden="true" />
        </Link>
      </header>
      <ListingCarousel listings={highlights} />
      <p>
        Provider catalogues and published services. Availability and ordering depend on the
        provider.
      </p>
    </section>
  );
}
