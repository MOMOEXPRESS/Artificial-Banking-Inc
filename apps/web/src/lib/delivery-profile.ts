import { deliveryCountryCodes } from "@policyvault/common";
export type DeliveryDetails = {
  firstName: string;
  lastName: string;
  phone: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
};
export type DeliveryProfile = {
  details: DeliveryDetails;
  phoneVerified: boolean;
  complete: boolean;
  missing: string[];
  smsAvailable?: boolean;
  addressSuggestionsAvailable?: boolean;
};
export const emptyDelivery: DeliveryDetails = {
  firstName: "",
  lastName: "",
  phone: "",
  line1: "",
  line2: "",
  city: "",
  region: "",
  postalCode: "",
  country: "",
};
export const deliveryChanged = "abi-delivery-changed";
export const countries = deliveryCountryCodes
  .map((code) => ({
    code,
    name: new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code,
  }))
  .sort((a, b) => a.name.localeCompare(b.name));
export function regionLabel(country: string) {
  return country === "US"
    ? "State"
    : country === "CA"
      ? "Province / territory"
      : country === "FR"
        ? "Région"
        : country === "GB"
          ? "County (optional)"
          : country === "AU"
            ? "State / territory"
            : "Region / state (optional)";
}
export function shippingDetails(d: DeliveryDetails) {
  return {
    name: `${d.firstName} ${d.lastName}`.trim(),
    line1: d.line1,
    line2: d.line2,
    city: d.city,
    region: d.region,
    postalCode: d.postalCode,
    country: d.country,
    phone: d.phone,
  };
}
export async function deliveryJson(r: Response) {
  const d = await r.json();
  if (!r.ok) throw Error(d.error?.message ?? "Couldn’t load your delivery details. Try again.");
  return d;
}
