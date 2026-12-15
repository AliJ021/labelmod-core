import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import {branchesOf} from "../sales/scope.ts";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { withActor } from "../db/actor.ts";
import { AuthError } from "../auth/service.ts";
import { can, requireForSession } from "../auth/permission.ts";
import { SettingError } from "../platform/settings.ts";
import { otpText, invoiceText } from "../worker/sms-copy.ts";
import { digestContent } from "../worker/digest.ts";
import { meliCredit, SmsError } from "../worker/sms.ts";
import { readNotifySettings } from "../worker/settings.ts";
import { encryptMeliKey, readMeliConnection } from "../platform/melipayamak-credential.ts";

const bodySchema = z.object({
  revision: z.number().int().nonnegative(),
  accountName: z.string().trim().max(100),
  apiKey: z.string().trim().min(1).max(2048).optional(),
  clearKey: z.boolean().optional(),
  digestEnabled: z.boolean().optional(),
  chequePattern: z.number().int().positive().max(2147483647).nullable().optional(),
  healthPattern: z.number().int().positive().max(2147483647).nullable().optional(),
  digestPattern: z.number().int().positive().max(2147483647).nullable().optional(),
  digestCopy: z.string().trim().min(1).max(750).optional(),
  transport: z.enum(["console", "panel"]).optional(),
  otpPattern: z.number().int().positive().max(2147483647).nullable().optional(),
  invoicePattern: z.number().int().positive().max(2147483647).nullable().optional(),
  otpCopy: z.string().trim().max(750).optional(),
  invoiceCopy: z.string().trim().max(750).optional(),
}).strict().refine((b) => !(b.clearKey && b.apiKey), { message: "حذف و جایگزینی هم‌زمان کلید مجاز نیست" });

export function registerMeliPayamakRoutes(app: FastifyInstance, db: Db, master: string | undefined, alternateReady=false): void {
  async function status(includeHistory=false) {
    const history=includeHistory ? (await sql<{day:string;state:string;rendered:string|null}>`
      SELECT report_date::text AS day,
        CASE WHEN state='sending' AND updated_at<now()-interval '2 minutes' THEN 'unknown' ELSE state END AS state,
        rendered FROM platform.manager_digest ORDER BY report_date DESC LIMIT 7
    `.execute(db)).rows : undefined;
    const r = await sql<{ accountName: string; hasKey: boolean; revision: number; updatedAt: Date }>`
      SELECT account_name AS "accountName",encrypted_key IS NOT NULL AS "hasKey",revision,updated_at AS "updatedAt",
        transport, otp_pattern AS "otpPattern", invoice_pattern AS "invoicePattern",
        digest_enabled AS "digestEnabled", digest_pattern AS "digestPattern",digest_copy AS "digestCopy",
        cheque_pattern AS "chequePattern", health_pattern AS "healthPattern",
        otp_copy AS "otpCopy", invoice_copy AS "invoiceCopy"
      FROM platform.melipayamak_credential WHERE singleton`.execute(db);
    if (!r.rows[0]) throw new SettingError("credential_missing", "تنظیم اتصال ملی‌پیامک آماده نیست", 503);
    const settings = await readNotifySettings(db);
    const receipts = includeHistory ? (await sql`
      SELECT i.id, sales.invoice_display_number(i.id) AS number,
        CASE WHEN d.state='sending' AND d.updated_at<now()-interval '2 minutes' THEN 'unknown' ELSE d.state END AS state,
        d.updated_at AS at, d.provider,d.reason,d.recipient_tail AS tail,d.provider_ref AS reference
      FROM platform.invoice_sms_dispatch d JOIN sales.invoice i ON i.id=d.invoice_id
      ORDER BY d.updated_at DESC LIMIT 25
    `.execute(db)).rows : undefined;
    return { ...r.rows[0], history, receipts, alternateReady, storageReady: Boolean(master), examples: {
      otp: otpText("123456"), invoice: invoiceText("فروشگاه نمونه", "۱۴۰۵", "۵۰٬۰۰۰", settings.webSiteUrl ? settings.webSiteUrl+"/?labelmod_receipts=1" : (settings.publicUrl||"https://example.com")+"/customer-receipts"),
    }, routing: {
      enabled: settings.smsEnabled, provider: settings.provider, sender: settings.sender,
      invoiceEnabled: settings.invoiceSms, customerReceiptsEnabled: settings.customerReceiptsEnabled,
      hasPublicUrl: Boolean(settings.publicUrl), chequeEnabled: settings.chequeDueSms, healthEnabled:settings.healthAlerts,
    } };
  }

  app.get("/settings/melipayamak-credential", async (req) => {
    if (!req.session) throw new AuthError("no_session", "وارد نشده‌اید");
    await requireForSession(db, req.session, "settings.view");
    const permission = await can(db, { userId: req.session.userId, viaPin: req.session.pinUnlocked, operation: "settings.security" });
    return { ...await status(permission.verdict === "allow" && await branchesOf(db, req.session.userId) === "all"), canEdit: permission.verdict === "allow" };
  });

  app.post("/settings/melipayamak-credit", async req => {
    if (!req.session) throw new AuthError("no_session", "وارد نشده‌اید");
    await requireForSession(db, req.session, "settings.security");
    const connection = await readMeliConnection(db, master);
    try { return { credit: await meliCredit(connection) }; }
    catch (error) {
      if (error instanceof SmsError) throw new SettingError("sms_credit_unavailable", error.message, 422);
      throw error;
    }
  });

  app.put("/settings/melipayamak-credential", async (req) => {
    if (!req.session) throw new AuthError("no_session", "وارد نشده‌اید");
    await requireForSession(db, req.session, "settings.security");
    const input = bodySchema.parse(req.body);
    if (input.digestCopy) {
      try { digestContent(input.digestCopy, {"حضوری":"۱","سایت":"۲","اینستاگرام":"۳","جمع":"۶"}); }
      catch { throw new SettingError("digest_template","قالب گزارش باید حداقل یک عدد از فهرست مجاز داشته باشد",422); }
    }
    const encrypted = input.apiKey ? encryptMeliKey(input.apiKey, master) : undefined;
    await withActor(db, { userId: req.session.userId, ip: req.ip }, async (trx) => {
      const prior = (await sql<{transport:string;has_key:boolean;revision:number;otp_pattern:number|null;invoice_pattern:number|null;otp_copy:string;invoice_copy:string}>`
        SELECT transport, encrypted_key IS NOT NULL AS has_key, revision,otp_pattern,invoice_pattern,otp_copy,invoice_copy
        FROM platform.melipayamak_credential WHERE singleton FOR UPDATE
      `.execute(trx)).rows[0];
      if (!prior || prior.revision !== input.revision)
        throw new SettingError("credential_conflict","تنظیمات هم‌زمان تغییر کرد. نسخهٔ تازه را دریافت کنید.",409);
      if ((input.transport ?? prior.transport) === "panel" && !input.accountName)
        throw new SettingError("missing_panel_user", "نام کاربری وب‌سرویس پنل لازم است", 422);
      const otpCopy=input.otpCopy ?? prior.otp_copy;
      const invoiceCopy=input.invoiceCopy ?? prior.invoice_copy;
      if ((input.otpPattern !== undefined || input.otpCopy !== undefined) &&
          (input.otpPattern === undefined ? prior.otp_pattern : input.otpPattern) &&
          otpCopy && !/^[^{}]*\{0\}[^{}]*$/.test(otpCopy))
        throw new SettingError("otp_pattern","رونوشت ورود باید دقیقاً یک جای کد {0} داشته باشد.",422);
      if ((input.invoicePattern !== undefined || input.invoiceCopy !== undefined) &&
          (input.invoicePattern === undefined ? prior.invoice_pattern : input.invoicePattern) &&
          invoiceCopy && !/^[^{}]*\{0\}[^{}]*\{1\}[^{}]*$/.test(invoiceCopy))
        throw new SettingError("invoice_pattern","شمارهٔ فاکتور {0} و سپس مبلغ {1} را هر کدام یک بار وارد کنید.",422);
      if (prior.has_key && input.transport &&
          prior.transport !== input.transport && !input.apiKey && !input.clearKey) {
        throw new SettingError("credential_transport","برای تغییر نوع اتصال، کلید همان سرویس را وارد کنید.",422);
      }
      const r = await sql<{ revision: number; hasKey: boolean }>`
        UPDATE platform.melipayamak_credential
        SET account_name=${input.accountName},
            encrypted_key=CASE WHEN ${Boolean(input.clearKey)} THEN NULL
              WHEN ${encrypted !== undefined} THEN ${encrypted ? JSON.stringify(encrypted) : null}::jsonb ELSE encrypted_key END,
            transport=coalesce(${input.transport ?? null}::text,transport),
            otp_pattern=CASE WHEN ${input.otpPattern !== undefined} THEN ${input.otpPattern ?? null}::int ELSE otp_pattern END,
            invoice_pattern=CASE WHEN ${input.invoicePattern !== undefined} THEN ${input.invoicePattern ?? null}::int ELSE invoice_pattern END,
            cheque_pattern=CASE WHEN ${input.chequePattern!==undefined} THEN ${input.chequePattern??null}::int ELSE cheque_pattern END,
            health_pattern=CASE WHEN ${input.healthPattern!==undefined} THEN ${input.healthPattern??null}::int ELSE health_pattern END,
            digest_enabled=coalesce(${input.digestEnabled ?? null}::boolean,digest_enabled),
            digest_pattern=CASE WHEN ${input.digestPattern !== undefined} THEN ${input.digestPattern ?? null}::int ELSE digest_pattern END,
            digest_copy=coalesce(${input.digestCopy ?? null}::text,digest_copy),
            otp_copy=coalesce(${input.otpCopy ?? null}::text,otp_copy),
            invoice_copy=coalesce(${input.invoiceCopy ?? null}::text,invoice_copy),
            revision=revision+1,updated_at=now(),updated_by=${req.session!.userId}::uuid
        WHERE singleton AND revision=${input.revision}
        RETURNING revision, encrypted_key IS NOT NULL AS "hasKey"`.execute(trx);
      if (!r.rows[0]) throw new SettingError("credential_conflict", "تنظیم اتصال هم‌زمان تغییر کرده؛ صفحه را تازه کنید", 409);
      await sql`INSERT INTO platform.audit_log(actor_id,action,entity,entity_id,"after",ip)
        VALUES(${req.session!.userId}::uuid,'credential.update','melipayamak','singleton',
          ${JSON.stringify({ revision: r.rows[0].revision, hasKey: r.rows[0].hasKey,
            keyChanged: encrypted !== undefined || Boolean(input.clearKey) })}::jsonb,${req.ip}::inet)`.execute(trx);
    });
    return { ...await status(await branchesOf(db,req.session.userId) === "all"), canEdit: true };
  });
}
