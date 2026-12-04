"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { deliveryChanged, deliveryJson, type DeliveryProfile } from "./delivery-profile";
export function AccountCompletionReminder({
  gFetch,
  isSessionUser,
  onComplete,
}: {
  gFetch: (p: string, i?: RequestInit) => Promise<Response>;
  isSessionUser: boolean;
  onComplete: () => void;
}) {
  const [profile, setProfile] = useState<DeliveryProfile | null>(null),
    [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!isSessionUser) return;
    let live = true;
    const load = () => {
      gFetch("/v1/auth/delivery")
        .then(deliveryJson)
        .then((p) => {
          if (live) {
            setProfile(p);
            setFailed(false);
          }
        })
        .catch(() => {
          if (live) setFailed(true);
        });
    };
    load();
    window.addEventListener(deliveryChanged, load);
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.removeEventListener(deliveryChanged, load);
      window.removeEventListener("focus", load);
    };
  }, [gFetch, isSessionUser]);
  if (!isSessionUser || (!failed && (!profile || profile.complete))) return null;
  return (
    <aside className="account-completion-reminder" aria-label="Account completion">
      <div>
        <strong>{failed ? "Check your delivery details" : "Complete your account"}</strong>
        <p>
          {failed
            ? "We couldn’t check your delivery information. Review it in Settings before purchasing."
            : "Add delivery details and verify your phone before buying physical products."}
        </p>
      </div>
      <Button variant="secondary" size="sm" onClick={onComplete}>
        Complete account
      </Button>
    </aside>
  );
}
