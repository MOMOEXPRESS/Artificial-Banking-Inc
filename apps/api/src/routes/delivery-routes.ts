import type express from "express";
import { z } from "zod";
import { currentUser, asyncRoute } from "./auth-routes.js";
import { csrfProblem } from "../auth/session.js";
import {
  checkPhoneCode,
  DeliveryError,
  getDelivery,
  saveDelivery,
  sendPhoneCode,
  smsReady,
} from "../delivery-profile.js";

export function registerDeliveryRoutes(app: express.Express) {
  const route = (
    fn: (userId: string, req: express.Request, res: express.Response) => unknown,
  ): express.RequestHandler =>
    asyncRoute(async (req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
      res.set("Cache-Control", "no-store");
      if (req.method !== "GET" && csrfProblem(req))
        return res.status(403).json({ error: { code: "CSRF_FAILED" } });
      try {
        return await fn(me.user.id, req, res);
      } catch (e) {
        if (e instanceof z.ZodError)
          return res.status(400).json({
            error: {
              code: "INVALID_DETAILS",
              message: e.issues[0]?.message ?? "Check your delivery details.",
            },
          });
        if (e instanceof DeliveryError)
          return res
            .status(e.status)
            .json({ error: { code: "DELIVERY_UNAVAILABLE", message: e.message } });
        throw e;
      }
    });
  app.get(
    "/v1/auth/delivery",
    route((id, _req, res) =>
      res.json({
        ...getDelivery(id),
        smsAvailable: smsReady(),
        addressSuggestionsAvailable: Boolean(process.env.MAPBOX_ACCESS_TOKEN),
      }),
    ),
  );
  app.put(
    "/v1/auth/delivery",
    route((id, req, res) => res.json(saveDelivery(id, req.body))),
  );
  app.post(
    "/v1/auth/delivery/phone/send",
    route(async (id, _req, res) => res.json(await sendPhoneCode(id))),
  );
  app.post(
    "/v1/auth/delivery/phone/check",
    route(async (id, req, res) =>
      res.json(await checkPhoneCode(id, z.string().parse(req.body.code))),
    ),
  );
  app.post(
    "/v1/auth/delivery/address-suggestions",
    route(async (_id, req, res) => {
      const q = z.string().trim().min(4).max(200).parse(req.body.q),
        country = z
          .string()
          .regex(/^[A-Z]{2}$/)
          .parse(req.body.country);
      if (!process.env.MAPBOX_ACCESS_TOKEN)
        return res.status(503).json({
          error: {
            code: "ADDRESS_SEARCH_UNAVAILABLE",
            message: "Address suggestions are not available. Enter your address manually.",
          },
        });
      // Permanent geocoding is required because the selected result is saved in a profile.
      const params = new URLSearchParams({
        q,
        country,
        types: "address",
        autocomplete: "true",
        permanent: "true",
        limit: "5",
        access_token: process.env.MAPBOX_ACCESS_TOKEN,
      });
      let r: Response;
      try {
        r = await fetch(`https://api.mapbox.com/search/geocode/v6/forward?${params}`, {
          signal: AbortSignal.timeout(6000),
        });
      } catch {
        throw new DeliveryError(502, "Address search is unavailable. Enter your address manually.");
      }
      if (!r.ok)
        throw new DeliveryError(502, "Address search is unavailable. Enter your address manually.");
      const data = (await r.json()) as {
        features?: {
          properties: {
            mapbox_id: string;
            full_address?: string;
            name?: string;
            context?: Record<
              string,
              { name?: string; region_code?: string; country_code?: string }
            >;
          };
        }[];
      };
      return res.json({
        suggestions: (data.features ?? []).map((f) => {
          const p = f.properties,
            c = p.context ?? {};
          return {
            id: p.mapbox_id,
            label: p.full_address ?? p.name,
            line1: p.name ?? "",
            city: c.place?.name ?? c.locality?.name ?? "",
            region: c.region?.region_code ?? c.region?.name ?? "",
            postalCode: c.postcode?.name ?? "",
            country: (c.country?.country_code ?? country).toUpperCase(),
          };
        }),
        attribution: "© Mapbox",
      });
    }),
  );
}
