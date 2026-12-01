"use client";
import { useEffect, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { Button } from "@/components/ui/button";
type Fetcher = (p: string, i?: RequestInit) => Promise<Response>;
async function json(r: Response) {
  const d = await r.json();
  if (!r.ok) throw Error(d.error?.message ?? "Account details could not be saved.");
  return d;
}
export function AccountProfilePanel({
  gFetch,
  isSessionUser,
}: {
  gFetch: Fetcher;
  isSessionUser: boolean;
}) {
  const [profile, setProfile] = useState<{
      name: string;
      email: string;
      avatarUrl: string | null;
    } | null>(null),
    [name, setName] = useState(""),
    [avatar, setAvatar] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!isSessionUser) return;
    let live = true;
    gFetch("/v1/auth/me")
      .then(json)
      .then((d) => {
        if (live) {
          setProfile(d.user);
          setName(d.user.name);
          setAvatar(d.user.avatarUrl ?? null);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [gFetch, isSessionUser]);
  async function picture(input: File) {
    setError("");
    if (!["image/png", "image/jpeg", "image/webp"].includes(input.type) || input.size > 5_000_000) {
      setError("Choose a PNG, JPEG or WebP picture smaller than 5 MB.");
      return;
    }
    setBusy(true);
    const url = URL.createObjectURL(input);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 160;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw Error("This browser could not prepare the picture.");
      const side = Math.min(image.width, image.height);
      ctx.drawImage(
        image,
        (image.width - side) / 2,
        (image.height - side) / 2,
        side,
        side,
        0,
        0,
        160,
        160,
      );
      setAvatar(canvas.toDataURL("image/png"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      URL.revokeObjectURL(url);
      setBusy(false);
    }
  }
  async function save() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const d = await json(
        await gFetch("/v1/auth/me", {
          method: "PATCH",
          body: JSON.stringify({ name: name.trim(), avatarUrl: avatar }),
        }),
      );
      setProfile(d.user);
      window.dispatchEvent(new CustomEvent("abi:profile-updated", { detail: { user: d.user } }));
      setNotice("Account details saved.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!isSessionUser)
    return (
      <p className="settings-note">
        Sign in with your own account to manage your personal profile. This session uses a guardian
        key.
      </p>
    );
  return (
    <section className="account-personal" aria-label="Personal details">
      <div className="account-profile-row">
        <button
          className="account-avatar"
          type="button"
          aria-label="Change profile picture"
          onClick={() => file.current?.click()}
          disabled={busy || !profile}
        >
          {avatar ? (
            <img src={avatar} alt="Your profile" />
          ) : (
            <span>{(name || "A").slice(0, 1).toUpperCase()}</span>
          )}
          <Camera size={17} />
        </button>
        <input
          ref={file}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void picture(f);
            e.target.value = "";
          }}
        />
        <div className="account-profile-fields">
          <label>
            Full name
            <input
              autoComplete="name"
              value={name}
              maxLength={80}
              disabled={busy || !profile}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <div>
            <span>Email</span>
            <p>{profile?.email ?? "Loading account…"}</p>
          </div>
        </div>
      </div>
      {avatar && (
        <button
          type="button"
          className="settings-text-button"
          disabled={busy}
          onClick={() => setAvatar(null)}
        >
          Remove picture
        </button>
      )}
      <div className="account-save-row">
        <Button
          disabled={
            busy ||
            !profile ||
            !name.trim() ||
            (name === profile.name && avatar === (profile.avatarUrl ?? null))
          }
          onClick={() => void save()}
        >
          Save account details
        </Button>
        {notice && <span role="status">{notice}</span>}
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
