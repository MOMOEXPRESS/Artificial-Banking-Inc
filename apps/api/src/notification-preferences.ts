import { z } from "zod";
export const notificationPreferencesSchema = z.object({
  balanceAlerts: z.boolean().default(true),
  productUpdates: z.boolean().default(false),
  wallets: z
    .record(
      z.string().min(1).max(100),
      z.object({
        enabled: z.boolean(),
        thresholdUsdc: z.string().regex(/^\d{1,9}([.]\d{1,6})?$/),
      }),
    )
    .refine((value) => Object.keys(value).length <= 100)
    .default({}),
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;
export function readNotificationPreferences(value: unknown): NotificationPreferences {
  const parsed = notificationPreferencesSchema.safeParse(value);
  return parsed.success ? parsed.data : notificationPreferencesSchema.parse({});
}
