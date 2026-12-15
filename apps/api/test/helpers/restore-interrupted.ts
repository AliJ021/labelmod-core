import assert from "node:assert/strict";
import { BackupStore } from "../../src/operations/backup-store.ts";
import { PostgresBackupDriver } from "../../src/operations/postgres-backup-driver.ts";
import { RestoreManager } from "../../src/operations/restore-manager.ts";

const [root,backupId,actorId,operationId,pgBin]=process.argv.slice(2);
const databaseUrl=process.env.DATABASE_URL;
assert.ok(root && backupId && actorId && operationId && pgBin && databaseUrl && process.send);
assert.match(new URL(databaseUrl).pathname,/^\/labelmod_apitest_[a-z0-9_]+$/);
const store=new BackupStore(root,"local-test","1".repeat(64));
const backup=await store.verify(backupId);
const driver=new PostgresBackupDriver(store,{databaseUrl,pgBin,writerHook:root},async()=>{});
driver.validatePrimary=async()=>{
  process.send!("validating");
  await new Promise<void>(()=>{ setInterval(()=>{},1000); });
};
await new RestoreManager(store,driver).restore({operationId,actorId,backupId,confirmedTimestamp:backup.createdAt});
