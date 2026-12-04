"use client";
import { useEffect, useState } from "react";
import { deliveryNoPostalCode } from "@policyvault/common";
import { Button } from "@/components/ui/button";
import { Check, Loader2 } from "lucide-react";
import {
  countries,
  deliveryChanged,
  deliveryJson,
  emptyDelivery,
  regionLabel,
  type DeliveryDetails,
  type DeliveryProfile,
} from "./delivery-profile";
type Fetcher = (p: string, i?: RequestInit) => Promise<Response>;
type Suggestion = {
  id: string;
  label: string;
  line1: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
};
export function AccountDeliveryPanel({
  gFetch,
  isSessionUser,
}: {
  gFetch: Fetcher;
  isSessionUser: boolean;
}) {
  const [profile, setProfile] = useState<DeliveryProfile | null>(null),
    [details, setDetails] = useState({ ...emptyDelivery }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [code, setCode] = useState(""),
    [sent, setSent] = useState(false),
    [retryAt, setRetryAt] = useState(0),
    [seconds, setSeconds] = useState(0),
    [suggestions, setSuggestions] = useState<Suggestion[]>([]),
    [search, setSearch] = useState(""),
    [searchMessage, setSearchMessage] = useState("");
  async function load() {
    setError("");
    try {
      const p = await deliveryJson(await gFetch("/v1/auth/delivery"));
      setProfile(p);
      setDetails(p.details);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  useEffect(() => {
    if (!isSessionUser) return;
    let live = true;
    gFetch("/v1/auth/delivery")
      .then(deliveryJson)
      .then((p) => {
        if (live) {
          setProfile(p);
          setDetails(p.details);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [gFetch, isSessionUser]);
  useEffect(() => {
    if (!retryAt) return;
    const tick = () => setSeconds(Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [retryAt]);
  useEffect(() => {
    setSuggestions([]);
    setSearchMessage("");
    if (!profile?.addressSuggestionsAvailable || search.trim().length < 4 || !details.country)
      return;
    let live = true;
    const timer = setTimeout(() => {
      gFetch("/v1/auth/delivery/address-suggestions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q: search, country: details.country }),
      })
        .then(deliveryJson)
        .then((d) => {
          if (live) {
            setSuggestions(d.suggestions);
            setSearchMessage(
              d.suggestions.length ? "" : "No suggestions found. Enter your address manually.",
            );
          }
        })
        .catch(() => {
          if (live) setSearchMessage("Address search is unavailable. Enter your address manually.");
        });
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, details.country, gFetch, profile?.addressSuggestionsAvailable]);
  function update(key: keyof DeliveryDetails, value: string) {
    setDetails((d) => ({ ...d, [key]: value }));
    setNotice("");
    if (key === "phone") {
      setSent(false);
      setCode("");
    }
    if (key === "country") {
      setSearch("");
      setSuggestions([]);
      setDetails((d) => ({ ...d, region: "", postalCode: "" }));
    }
  }
  async function save() {
    const p = await deliveryJson(
      await gFetch("/v1/auth/delivery", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(details),
      }),
    );
    setProfile((v) => ({ ...v, ...p }));
    setDetails(p.details);
    window.dispatchEvent(new Event(deliveryChanged));
    return p as DeliveryProfile;
  }
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const verified = profile?.phoneVerified && details.phone === profile.details.phone;
  if (!isSessionUser) return null;
  return (
    <section className="account-delivery" id="delivery-details" aria-labelledby="delivery-heading">
      <header className="account-delivery-heading">
        <div>
          <h2 id="delivery-heading">Delivery details</h2>
          <p>Your recipient information for physical purchases.</p>
        </div>
        <span className="delivery-status">
          {profile && JSON.stringify(details) !== JSON.stringify(profile.details)
            ? "Unsaved changes"
            : profile?.complete
              ? "Complete"
              : "Action needed"}
        </span>
      </header>
      {!profile ? (
        <>
          <p role="status">
            {error ? "Delivery details couldn’t be loaded." : "Loading delivery details…"}
          </p>
          {error && (
            <Button variant="secondary" onClick={() => void load()}>
              Try again
            </Button>
          )}
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              const p = await save();
              setNotice(
                p.complete
                  ? "Delivery details saved. Your account is ready for physical purchases."
                  : "Details saved. Complete the remaining fields and verify your phone before purchasing physical products.",
              );
            });
          }}
        >
          <fieldset disabled={busy} className="delivery-fields">
            <legend className="sr-only">Recipient and delivery address</legend>
            <label>
              First name
              <input
                autoComplete="shipping given-name"
                maxLength={80}
                value={details.firstName}
                onChange={(e) => update("firstName", e.target.value)}
              />
            </label>
            <label>
              Last name
              <input
                autoComplete="shipping family-name"
                maxLength={80}
                value={details.lastName}
                onChange={(e) => update("lastName", e.target.value)}
              />
            </label>
            <div className="delivery-full">
              <label>
                Phone number
                <input
                  type="tel"
                  autoComplete="shipping tel"
                  placeholder="+33 6 12 34 56 78"
                  value={details.phone}
                  maxLength={24}
                  onChange={(e) => update("phone", e.target.value.replace(/[\s().-]/g, ""))}
                />
              </label>
              <div className="delivery-phone-actions">
                {verified ? (
                  <span className="delivery-verified">
                    <Check size={15} />
                    Phone verified
                  </span>
                ) : (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy || !details.phone || !profile.smsAvailable || seconds > 0}
                    onClick={() =>
                      void act(async () => {
                        await save();
                        await deliveryJson(
                          await gFetch("/v1/auth/delivery/phone/send", { method: "POST" }),
                        );
                        setSent(true);
                        setRetryAt(Date.now() + 60000);
                        setNotice("Code sent. Check your text messages.");
                      })
                    }
                  >
                    {seconds > 0
                      ? `Resend in ${seconds}s`
                      : sent
                        ? "Resend code"
                        : "Send verification code"}
                  </Button>
                )}
              </div>
              {!profile.smsAvailable && !verified && (
                <p className="delivery-help">
                  SMS verification isn’t available yet. Save your details now and verify your phone
                  when it’s available.
                </p>
              )}
              {sent && !verified && (
                <div className="delivery-code">
                  <label>
                    Verification code
                    <input
                      autoComplete="one-time-code"
                      inputMode="numeric"
                      value={code}
                      maxLength={10}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                    />
                  </label>
                  <Button
                    type="button"
                    disabled={busy || code.length < 4}
                    onClick={() =>
                      void act(async () => {
                        const p = await deliveryJson(
                          await gFetch("/v1/auth/delivery/phone/check", {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ code }),
                          }),
                        );
                        setProfile((v) => ({ ...v, ...p }));
                        setSent(false);
                        setCode("");
                        setNotice("Phone verified.");
                        window.dispatchEvent(new Event(deliveryChanged));
                      })
                    }
                  >
                    Verify phone
                  </Button>
                </div>
              )}
            </div>
            <label className="delivery-full">
              Country / territory
              <select
                autoComplete="shipping country"
                value={details.country}
                onChange={(e) => update("country", e.target.value)}
              >
                <option value="">Choose a country</option>
                {countries.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="delivery-full">
              <label>
                Street address
                <input
                  autoComplete="shipping address-line1"
                  maxLength={100}
                  value={details.line1}
                  onChange={(e) => {
                    update("line1", e.target.value);
                    setSearch(e.target.value);
                  }}
                  aria-describedby="delivery-address-help"
                />
              </label>
              <p id="delivery-address-help" className="delivery-help">
                {profile.addressSuggestionsAvailable
                  ? "Choose a suggestion or enter your address manually."
                  : "Enter your address manually. Address suggestions will be available once enabled."}
              </p>
              {suggestions.length > 0 && (
                <div className="delivery-suggestions" aria-label="Address suggestions">
                  <ul>
                    {suggestions.map((s) => (
                      <li key={s.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setDetails((d) => ({
                              ...d,
                              line1: s.line1,
                              city: s.city,
                              region: s.region,
                              postalCode: s.postalCode,
                              country: s.country,
                            }));
                            setSearch("");
                            setSuggestions([]);
                          }}
                        >
                          {s.label}
                        </button>
                      </li>
                    ))}
                  </ul>
                  <small>© Mapbox</small>
                </div>
              )}
              {searchMessage && (
                <p role="status" className="delivery-help">
                  {searchMessage}
                </p>
              )}
            </div>
            <label className="delivery-full">
              Apartment, suite, etc. (optional)
              <input
                autoComplete="shipping address-line2"
                maxLength={100}
                value={details.line2}
                onChange={(e) => update("line2", e.target.value)}
              />
            </label>
            <label>
              City / town
              <input
                autoComplete="shipping address-level2"
                maxLength={100}
                value={details.city}
                onChange={(e) => update("city", e.target.value)}
              />
            </label>
            <label>
              {regionLabel(details.country)}
              <input
                autoComplete="shipping address-level1"
                maxLength={100}
                value={details.region}
                onChange={(e) => update("region", e.target.value)}
              />
            </label>
            <label>
              {details.country === "US"
                ? "ZIP code"
                : deliveryNoPostalCode.has(details.country)
                  ? "Postal code (optional)"
                  : "Postal code"}
              <input
                autoComplete="shipping postal-code"
                maxLength={20}
                value={details.postalCode}
                onChange={(e) => update("postalCode", e.target.value)}
              />
            </label>
          </fieldset>
          <p className="delivery-help">
            Your name, verified phone and delivery address are required before buying physical
            products. We share delivery details with the seller and delivery provider for your
            order.
          </p>
          <Button type="submit" disabled={busy}>
            {busy && <Loader2 size={15} className="animate-spin" />}Save delivery details
          </Button>
        </form>
      )}
      {error && (
        <p role="alert" className="delivery-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="delivery-help">
          {notice}
        </p>
      )}
    </section>
  );
}
