import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { createReadStream } from "node:fs";
import { z } from "zod";
import { sql } from "kysely";
import { safeEqual } from "../auth/password.ts";
import { AuthService, AuthError } from "../auth/service.ts";
import { TwoFactorService } from "../auth/two-factor.ts";
import { requireForSession, ForbiddenError } from "../auth/permission.ts";
import { branchesOf } from "../sales/scope.ts";
import type { Db } from "../db/client.ts";
import { RestoreManager } from "./restore-manager.ts";
import { RestoreCheckError } from "./restore-checks.ts";
import { terminalPhase } from "./backup-store.ts";

const restoreInput=z.object({backupId:z.string().uuid(),operationId:z.string().uuid(),confirmedTimestamp:z.string().datetime(),password:z.string().min(1).max(1024),factorKind:z.enum(["totp","recovery"]),code:z.string().trim().min(6).max(100)}).strict();
export async function buildManagementApp(deps:{db:Db;manager:RestoreManager;rpcToken:string;restoreEnabled?:boolean}) {
  if(!/^[a-f0-9]{64,128}$/i.test(deps.rpcToken)) throw new Error("کلید کانال مدیریت نامعتبر است.");
  const app=Fastify({logger:false,bodyLimit:8192});
  const auth=new AuthService(deps.db),factor=new TwoFactorService(deps.db),store=deps.manager.store;
  // All calls arrive from the API over one private Unix socket, which has no IP address.
  await app.register(rateLimit,{global:false,keyGenerator:()=>"management-socket"});
  app.addHook("onRequest",async(req,reply)=>{
    if(typeof req.headers.authorization!=="string" || !safeEqual(req.headers.authorization,"Bearer "+deps.rpcToken)) return reply.code(401).send({error:{code:"manager_auth",message:"دسترسی کانال مدیریت معتبر نیست."}});
    reply.header("Cache-Control","no-store");
  });
  app.setErrorHandler((error,_req,reply)=>{
    if(error instanceof RestoreCheckError) return reply.code(409).send({error:{code:"backup_check",message:error.message}});
    if(error instanceof z.ZodError) return reply.code(400).send({error:{code:"invalid",message:"ورودی عملیات کامل و معتبر نیست."}});
    if(error instanceof AuthError || error instanceof ForbiddenError) return reply.code(403).send({error:{code:"backup_forbidden",message:error.message}});
    if((error as {statusCode?:number}).statusCode===429) return reply.code(429).send({error:{code:"rate_limited",message:"تعداد تلاش‌ها زیاد است؛ بعداً دوباره تلاش کنید."}});
    return reply.code(409).send({error:{code:"backup_blocked",message:"عملیات تأیید نشد؛ وضعیت و تاریخچهٔ بازیابی را بررسی کنید."}});
  });
  async function guard(token:unknown,operation:string) {
    if(typeof token!=="string" || token.length>1024) throw new AuthError("no_session","نشست انسانی معتبر لازم است.");
    const session=await auth.resolve(token);
    if(!session || session.pinUnlocked || session.enrollmentOnly) throw new AuthError("no_session","نشست کامل با رمز و عامل دوم لازم است.");
    await requireForSession(deps.db,session,operation);
    if(await branchesOf(deps.db,session.userId)!=="all") throw new AuthError("no_session","بکاپ سراسری فقط برای مدیر مجاز همهٔ شعب است.");
    return session;
  }
  // سابقهٔ بکاپ و ردّ حسابرسی (مهاجرت ۱۲۲). این سرویس با نقش مالک وصل است؛ نقش برنامه
  // حق نوشتن در `platform.backup_event` را ندارد تا API نتواند زنگ نسخهٔ بیرونی را با یک
  // «دانلود» جعلی خاموش کند.
  async function record(actorId:string,action:"backup.create"|"backup.download"|null,manifest:{id:string;bytes:number;sha256:string;createdAt:string},event:"created"|"downloaded"|null) {
    await deps.db.transaction().execute(async trx=>{
      await sql`SELECT platform.set_actor(${actorId}::uuid)`.execute(trx);
      if(action) await sql`SELECT platform.audit(${action},'backup',${manifest.id},${JSON.stringify({bytes:manifest.bytes,sha256:manifest.sha256,createdAt:manifest.createdAt})}::jsonb,${actorId}::uuid)`.execute(trx);
      if(event) await sql`SELECT platform.record_backup_event(${event},'manager',${manifest.id},${manifest.bytes},${manifest.sha256},${actorId}::uuid)`.execute(trx);
    });
  }
  app.get("/status",async req=>{
    await guard(req.headers["x-labelmod-session"],"backup.view");
    const jobs=(await store.jobs()).map(({id,backupId,createdAt,updatedAt,phase,error,safetyBackupId,rehearsedAt,verifiedAt,sourceCompared})=>
      ({id,backupId,createdAt,updatedAt,phase,error,safetyBackupId,rehearsedAt,verifiedAt,sourceCompared}));
    const drill=await sql<{attempt:string|null;success:string|null;status:string}>`
      SELECT last_attempt::text AS attempt,last_ok_drill::text AS success,status
        FROM platform.restore_drill_status`.execute(deps.db);
    const operation=await store.operationState();
    return {available:true,restoreEnabled:deps.restoreEnabled !== false,backups:await store.backups(),jobs,drill:drill.rows[0],busy:operation.busy,
      needsRecovery:operation.abandoned||jobs.some(j=>j.phase==="manual_recovery"||(!operation.busy&&!terminalPhase(j.phase)))};
  });
  app.post("/backup",{config:{rateLimit:{max:4,timeWindow:"1 hour"}}},async req=>{
    const session=await guard(req.headers["x-labelmod-session"],"backup.create");
    const backup=await deps.manager.createBackup();
    // فقط ساختِ مهروموم‌شده ثبت می‌شود؛ شکست پیش از این خط زنگ «بکاپ تازه نیست» را خاموش نمی‌کند.
    await record(session.userId,"backup.create",backup,"created");
    return backup;
  });
  app.get("/download/:id",async(req,reply)=>{
    const session=await guard(req.headers["x-labelmod-session"],"backup.download");
    const {id}=z.object({id:z.string().uuid()}).parse(req.params);
    const manifest=await store.verify(id);
    // چه کسی دادهٔ کامل را بیرون برد، **پیش از** ارسال در لاگ حسابرسی می‌نشیند، حتی اگر
    // دانلود نیمه‌کاره بماند. «نسخهٔ بیرونی» اما فقط با پایان کامل پاسخ ثبت می‌شود؛ شکست
    // ثبت زنگ را روشن نگه می‌دارد، که جهت امن است.
    await record(session.userId,"backup.download",manifest,null);
    reply.raw.once("finish",()=>{void record(session.userId,null,manifest,"downloaded").catch(()=>{});});
    return reply.type("application/octet-stream").header("Content-Disposition",`attachment; filename="labelmod-${id}.dump"`).send(createReadStream(store.file(id,"dump")));
  });
  app.post("/restore",{config:{rateLimit:{max:5,timeWindow:"10 minutes"}}},async(req,reply)=>{
    const token=req.headers["x-labelmod-session"],session=await guard(token,"backup.restore");
    if(deps.restoreEnabled === false) throw new AuthError("no_session","بازیابی سراسری فقط از سرویس مدیریت میزبان در دسترس است.");
    const body=restoreInput.parse(req.body);
    await auth.reauthenticate(token as string,body.password);
    const ok=body.factorKind==="totp" ? await factor.verifyTotpFor(session.userId,body.code) : await factor.consumeRecoveryCode(session.userId,body.code);
    if(!ok) throw new AuthError("bad_code","کد عامل دوم معتبر نیست.");
    if(body.factorKind==="totp") await store.consumeFactor(session.userId,body.code);
    const job=await deps.manager.restore({backupId:body.backupId,operationId:body.operationId,confirmedTimestamp:body.confirmedTimestamp,actorId:session.userId});
    return reply.code(202).send(job);
  });
  return app;
}
